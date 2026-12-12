# First deploy log

What happened the first time Option B went from code to a running workstation, on 2026-12-04 (times in UTC). It keeps the errors verbatim and lists what is still unconfirmed. The clean walkthrough is [cloud-setup.md](cloud-setup.md).

Account details are left out: this repo is public.

## Timeline

| Time | Step | Result |
|---|---|---|
| 21:52 | `cdk deploy` (first) | Stack created in about 4 minutes; 31 resources |
| 21:55 | First boot | Bootstrap stopped at the data volume: refused to format it (issue 1) |
| 22:21 | `cdk deploy` with the fix | Instance restarted, not replaced; about 1 minute |
| 22:23–22:25 | Bootstrap, re-run over Run Command | Finished: volume formatted and mounted, Tailscale, Docker, Node, Claude Code, t3, and the idle timer installed |
| ~22:30 | `sudo tailscale up --ssh` in a browser Session Manager shell | Enrolled with the login link; no auth key |
| ~22:35 | `t3 up --connect --no-lan --headless` | Signed in; reachability check failed on stale DNS (issue 2) |
| ~22:40 | `t3 service protect` | Applied, with tailscaled and ssh protected |
| ~22:44 | `t3 connect status` | `✓ Other devices can reach this machine · Tunnel connected · 4 connections · QUIC` |
| ~22:45 | Phone and Mac | Workstation visible; had to tap Add/Enable on each device before it was usable |
| ~23:00 | Session Manager shell closed | Left the instance alone |
| 23:51 | Idle stop | `[idle-shutdown] idle for 50 minutes; stopping the instance`, from the previous boot's journal, read on 2026-12-11. EC2 state reason `Client.InstanceInitiatedShutdown`, and CloudTrail shows no `StopInstances` call |
| 2026-12-11 17:55 | `cdk deploy` with the review fixes | The instance was stopped; CloudFormation updated the user data and **started** it. Then `sudo workstation-bootstrap` over Run Command put the new idle check in `/opt/workstation/idle-shutdown.sh` |
| 2026-12-12 18:18:02 | Start from the phone shortcut | OS booted 18:18:10; Session Manager online 18:18:28; a T3 message from the phone went through about 18:19:42. Sign-ins all intact |
| 2026-12-12 18:23–18:26 | Disaster recovery section 2: restore a file from a snapshot | Restored today's snapshot to a temporary volume. Attaching at `/dev/sdf` failed (`Attachment point /dev/sdf is already in use`; the data volume holds it), so it went on `/dev/sdg`. Mounted read-only; `projects/cloudmancer.io/package.json` matched the live copy. Detached and deleted the temporary volume |
| 2026-12-12 18:27:26 | Disaster recovery section 3: replace the instance. Stop from the phone shortcut | Stopped |
| 18:27:29 | Detach the data volume, turn off termination protection | Done in 3 seconds |
| 18:27:35–18:29:19 | `cdk deploy` with `amiId` changed to Ubuntu 24.04 `20261211` | Replaced the instance and the volume attachment in 72 seconds. CloudFormation also repointed the power controller's Lambda and its IAM policy at the new instance, though `cdk diff` didn't list them. Deleting the old attachment raised no error. The new instance has termination protection on again |
| 18:29:39–18:30:31 | First boot of the replacement | Session Manager online 20 seconds after the deploy; bootstrap finished in under a minute, because the user tools were already on the data volume |
| ~18:32 | Checks on the new instance | `/home/ubuntu` mounted from the data volume; `t3code.service` running; `t3 connect status` reachable; gh, Claude, and the Git name and email intact. Tailscale came up logged out, as expected |
| ~18:33 | `t3 service protect --yes`, then `t3 service restart` | Drop-ins rewritten; the server's OOM score is `-900` only after the restart |
| 19:21:16 | Idle stop on the replacement | `[idle-shutdown] idle for 47 minutes; stopping the instance`. Bootstrap had installed the idle timer on the new root disk with no manual step. Started again from the phone at 19:54 |

## Issue 1: bootstrap refused to format the new data volume (fixed)

```text
[bootstrap] mounting the data volume
[mount-storage] blkid found nothing on /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol<id>, but it is not blank; refusing to format
```

**Cause.** `scripts/mount-storage.sh` only formatted the volume if `blkid` found nothing *and* the first MiB read as zeros. The zero check was wrong. The volume was brand new (no snapshot) and encrypted, and every 4 KiB block after the first read as random bytes:

```text
cmp: /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol<id> /dev/zero differ: byte 4097, line 1
0000000 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
*
0004096 85 59 c6 a4 2e 82 37 f1 cf a2 40 13 46 53 2b 7f
262143 nonzero 4K blocks in first 1GiB
```

No logs showed anything writing to the disk. AWS documents this: before first use, EBS blocks "are zeroed or contain cryptographically pseudorandom data" ([EBS data protection](https://docs.aws.amazon.com/ebs/latest/userguide/data-protection.html)).

**Fix.** Commit `56e13f9` dropped the zero check. `blkid -p` finding no filesystem, partition table, or RAID/LUKS signature is the test again, and a new test covers a volume of pseudorandom bytes. The check did its job in one sense: it refused to format data it couldn't name, and nothing was lost.

**Getting the fix onto the instance.** `cdk deploy` published the new scripts and restarted the instance. A restart doesn't re-run user data, and `workstation-bootstrap` is installed at the end of bootstrap, so it didn't exist yet. The user data was re-run through Run Command instead (the command is in [cloud-setup.md step 3](cloud-setup.md#step-3-check-that-bootstrap-finished)).

## Issue 2: T3 Connect "NOT reachable" right after sign-in (cleared on its own)

```text
✓ Signed in to T3 Connect as <your T3 account>
Service installed · t3@0.1.13
Log: /home/ubuntu/.t3/userdata/logs/boot-service.log
Checking T3 Connect...
✕ T3 Connect is NOT reachable from other devices
  The T3 Connect address resolves in public DNS, but this network's DNS still has an old cached answer that it does not exist.
  Fix: Wait. The cached answer usually clears within about 30 minutes.
  More info: https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-connect-troubleshooting.md#the-t3-connect-address-does-not-resolve-or-answer
```

**Cause, as T3 reports it.** The workstation's T3 Connect address was created moments before the check, and the VPC's DNS resolver had cached an earlier "does not exist" answer for it.

**Status.** About 10 minutes later, `t3 connect status` passed, and the phone and Mac could reach the workstation.

**Follow-up.** Run `t3 status` on the instance and confirm it no longer shows the ✕ block. Also watch whether the warning comes back after a stop and start, when the tunnel reconnects.

## Answered by this deploy

- **Where `t3` installs on Linux:** `~/.local/bin/t3`, not `~/.t3/bin` as on macOS. The idle check's fallback already handled both.
- **Whether the T3 service has `~/.local/bin` on its `PATH`:** the server process doesn't (`/usr/local/sbin:/usr/local/bin:...:/snap/bin`), but the processes it starts do (`/home/ubuntu/.local/bin:/home/ubuntu/.nvm/versions/node/v26.14.0/bin:...`). The agent check below confirms it for agents.
- **Whether a Session Manager shell counts as activity:** yes. The idle check logged `in use: login session` while a browser shell was open.
- **CDK's "may be replaced" on a user-data change:** it was a restart. The instance ID and data volume stayed the same.

- **What signing in to Claude Code brings with it (2026-12-11):** the claude.ai account's connectors. Signing in with a work (Team) account put 38 connectors on the box, Linear, Slack, Gmail and Drive among them, already connected with no further login. Sign in with the account whose tools you want the box to have ([cloud-setup.md step 8](cloud-setup.md#step-8-sign-in-to-github-and-claude-code)).
- **The box's AWS identity:** `aws sts get-caller-identity` on the instance returns the instance role, with no credentials stored ([Giving the workstation more access](cloud-setup.md#giving-the-workstation-more-access)).
- **Security choices for the walkthrough:** T3's "Require approval for new devices" on every environment, MFA and a passkey on the T3 account. The full list is in [Securing the workstation](cloud-setup.md#securing-the-workstation).

## Still to confirm

- [ ] An agent thread on the workstation finds `node`, `pnpm`, and `claude` ([cloud-setup.md step 9](cloud-setup.md#step-9-clone-a-project-and-run-an-agent)).
- [x] The idle stop actually stops the instance after 45 quiet minutes ([step 10](cloud-setup.md#step-10-watch-the-idle-stop)). Its log on 2026-12-04 counted down from 23 to 44 minutes, five minutes apart, then stopped at 50 (the 5-minute timer adds up to 5).
- [x] A Tailscale SSH session registers as a logind session (2026-12-11: `loginctl` listed an `ubuntu` session on `pts/1`), the signal the idle check reads. The phone session closed at 20:02:10, one second before the next check, so no check ran while it was open.
- [x] The idle check sees T3 threads (2026-12-11). With no shell open, the log read `in use: T3 thread "<title>" in /home/ubuntu/projects/cloudmancer.io, updated 9 minutes ago`, and the minutes counted from the thread's own update, as the review fix intended. No `t3 thread list failed` lines.
- [ ] A T3 passkey made on one device works on the others.
- [x] GitHub and Claude Code sign-ins survive a stop and start (2026-12-12). After an overnight idle stop and a start from the phone, `gh auth status` still showed `Cloudmancermedia` over HTTPS, `claude auth status` still showed `loggedIn: true`, the Git name and email were unchanged, and `t3 connect status` still had its stored credential. No new logins. All of these live under `/home/ubuntu`, on the data volume.
- [x] The T3 Connect DNS warning doesn't return after a stop and start (issue 2). On 2026-12-11, after a week stopped, `t3 connect status` read `✓ Other devices can reach this machine · Tunnel connected · 4 connections · QUIC` within two minutes of boot.
- [ ] Whether AWS Budgets sends a confirmation email to the alert address.
- [x] The power controller from the phone: start, stop, and status (2026-12-12, iOS Shortcuts; CloudTrail shows the controller's function making the `StartInstances` and `StopInstances` calls). Hold not tried. The phone Start at 18:18:02 UTC had the OS booted at 18:18:10 and Session Manager online by 18:18:28, and a T3 message from the phone went through at about 18:19:42, about 100 seconds after the tap ([ios-shortcuts.md](ios-shortcuts.md)).
- [x] Disaster recovery (2026-12-12): section 2 (restore a file from a snapshot) and section 3 (replace the instance, here for a new Ubuntu image) both work, with the fixes in the timeline. Section 1 (re-run bootstrap) ran on 2026-12-11. Section 4 (data volume lost) is not run ([disaster-recovery.md](disaster-recovery.md)).
- [x] An agent thread started from the phone clones a repo, makes a change, and pushes a branch with the box's GitHub sign-in (2026-12-11). The same thread was then continued from a Mac. The commit's author was `Ubuntu <ubuntu@<hostname>>`, because Git had no name or email set; step 8 now sets them.
- [x] An agent thread runs `aws sts get-caller-identity` and gets the instance role, then a command the role is granted (2026-12-11). After `cdk deploy -c instanceManagedPolicies=ReadOnlyAccess` (34 seconds, no restart), a thread started from the phone got `assumed-role/T3Workstation-WorkstationInstanceInstanceRole.../<instance-id>` and `aws ec2 describe-instances` returned `["running"]`. No AWS credentials are stored on the box.
- [x] Each way in from the phone works: T3 terminal (passed 2026-12-11; it doesn't create a login session, so on its own it may not count as activity), Tailscale SSH (passed 2026-12-11 from Termius over the phone's Tailscale connection; Tailscale is now an optional step), Session Manager (passed 2026-12-11 from the AWS Console mobile app) ([cloud-setup.md](cloud-setup.md#getting-in-from-your-phone-when-something-breaks)).
- [ ] Teardown leaves nothing billing: after `cdk destroy` and deleting the kept volume and its snapshots, no volume, snapshot, or secret is left ([cloud-setup.md](cloud-setup.md#tearing-it-down)).

## Picking this up again

Where it stands (2026-12-11): the stack runs the reviewed scripts. Steps 1–7 of [cloud-setup.md](cloud-setup.md) are done, and resume steps 1, 3 and 5 below were done on 2026-12-11. Steps 8–9 (GitHub and Claude sign-in, the first project and agent thread) are not confirmed. The code is on the branch `feat/cloud-hardening`, in draft PR #1.

1. **Start the instance.** From the console (**Instance state → Start instance**), or the power controller's `start` action. The idle stop gives every fresh boot a full 45 minutes.
2. **Open a shell:** browser Session Manager ([cloud-setup.md step 2](cloud-setup.md#step-2-open-a-shell-on-the-instance)), then `sudo -iu ubuntu`.
3. **Confirm the idle stop stopped it.** The journal from the previous boot is still on the root disk:

   ```bash
   sudo journalctl -b -1 -u workstation-idle-shutdown.service -o cat | grep '^\[idle' | tail -5
   ```

   The last line should read `[idle-shutdown] idle for 45 minutes; stopping the instance` (or a number above 45). Copy it into the timeline above with its time (drop `-o cat` to see times).
4. **Recheck T3 Connect after a stop and start** (issue 2): `t3 status` and `t3 connect status`. Note whether the DNS warning comes back.
5. **Put the reviewed idle check on the instance.** The deployed instance runs the idle check from before the PR review, which counted a recent thread update from each check rather than from the update (stopping near 90 minutes, not 45) and never matched Session Manager processes. From the laptop, `pnpm cdk deploy`; a script change restarts the instance, so save your work first ([cloud-setup.md](cloud-setup.md#updating-the-scripts-later)). Then on the instance, `sudo workstation-bootstrap`.
6. **Continue at [cloud-setup.md step 8](cloud-setup.md#step-8-sign-in-to-github-and-claude-code):** `gh auth login`, `claude auth login`, clone a project into `~/projects`, and run the agent check from the phone.
7. **Tick off the rest of "Still to confirm"**, then mark PR #1 ready.

To redeploy from the laptop, `pnpm` must be on your `PATH` (README prerequisites): CDK's bundler calls it directly, so `corepack pnpm cdk ...` alone fails with `pnpm: command not found`.
