# Option B: deploy and set up the cloud workstation

Every step from an empty AWS account to a workstation you drive from your phone, in the order it was first done on 2026-12-04. For the no-cloud alternative, see [Option A](local-host-setup.md). What happened on that first run, including the errors, is in [first-deploy-log.md](first-deploy-log.md).

Bootstrap sets up the machine on its own. The steps here need a person: your approval to spend money, and your sign-ins to T3, GitHub, and Claude. Everything runs through AWS and T3: no other account is needed. Plain SSH through Tailscale is an optional extra, in the [appendix](#appendix-ssh-with-tailscale-optional).

Before you start, finish the README's [Prerequisites](../README.md#prerequisites): Node and pnpm, an AWS profile for an account that is CDK-bootstrapped in `us-east-1`, the AZ check, and a budget alert email.

## Step 1. Deploy

```bash
export AWS_PROFILE=<your-profile>
pnpm cdk diff -c budgetEmail=<you@example.com> --no-change-set   # read-only; review before you spend money
pnpm cdk deploy -c budgetEmail=<you@example.com>
```

Leave out `-c budgetEmail=...` if you put it in `~/.cdk.json`. `--no-change-set` keeps the diff read-only; without it, CDK creates a CloudFormation change set.

The first deploy takes about 4 minutes. It creates 31 resources and prints four outputs; keep them:

| Output | Used for |
|---|---|
| `InstanceId` | Session Manager, the console, and the AWS CLI |
| `DataVolumeId` | Disaster recovery |
| `PowerControllerUrl` | The phone buttons ([ios-shortcuts.md](ios-shortcuts.md)) |
| `TokenSecretName` | Reading the power controller's token |

Billing starts now. The instance boots straight away (CloudFormation can't create it stopped), runs bootstrap, and costs about $0.07 an hour while it runs. Stopped, the stack costs about $6 a month, mostly the two disks.

## Step 2. Open a shell on the instance

No SSH keys and no open ports: the first shell goes through AWS Session Manager. Two ways in:

- **Browser, nothing to install.** In the EC2 console, select the instance, choose **Connect**, then the **Session Manager** tab, then **Connect**. Direct link: `https://us-east-1.console.aws.amazon.com/ec2/home?region=us-east-1#ConnectToInstance:instanceId=<InstanceId>`.
- **Terminal.** Install the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html), then `aws ssm start-session --region us-east-1 --target <InstanceId>`.

The shell starts as `ssm-user`. Use `sudo` for root and `sudo -iu ubuntu` for the user that owns your work.

An open Session Manager shell counts as activity, so the idle stop won't stop the instance under you.

## Step 3. Check that bootstrap finished

Bootstrap runs a few minutes after boot (about 2 minutes on the first run). In the shell:

```bash
grep '^\[' /var/log/workstation-bootstrap.log   # one line per stage; the last says "done"
cat /var/lib/workstation/bootstrap-complete     # timestamp, only written when bootstrap finished
findmnt /home/ubuntu                            # must show /dev/nvme1n1, the data volume, not the root disk
systemctl list-timers workstation-idle-shutdown.timer
```

A good run ends with:

```text
[bootstrap] installing user tools
...
[install-user-tools] installing T3 Code
[bootstrap] done. Next: T3 Connect, GitHub, and Claude Code (docs/cloud-setup.md steps 4-7)
```

If bootstrap failed partway, fix the cause and run `sudo workstation-bootstrap`. Every stage is safe to repeat. If it failed before the last stage, `workstation-bootstrap` doesn't exist yet; re-run the user data directly:

```bash
T=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 300")
curl -fsS -H "X-aws-ec2-metadata-token: $T" http://169.254.169.254/latest/user-data | sudo bash
```

## Step 4. Sign in to T3 Connect

As `ubuntu` (`sudo -iu ubuntu` in a Session Manager shell):

```bash
t3 up --connect --no-lan --headless
```

The Linux installer puts `t3` in `~/.local/bin`. If a shell can't find it: `export PATH="$HOME/.local/bin:$PATH"`.

`t3 up` installs the T3 Connect relay client, then prints a device link and code:

```text
Sign in to T3 Connect. Open on any device:
  https://accounts.t3.codes/device?user_code=XXXX-XXXX
Code: XXXX-XXXX
Waiting for approval. Expires in 10 min. Ctrl+C cancels.
```

Open the link, sign in with your T3 account, and approve. It then installs the background service and checks that other devices can reach it.

**Expect a DNS warning on the first run.** On 2026-12-04 the check failed right after sign-in:

```text
✕ T3 Connect is NOT reachable from other devices
  The T3 Connect address resolves in public DNS, but this network's DNS still has an old cached answer that it does not exist.
  Fix: Wait. The cached answer usually clears within about 30 minutes.
```

The new T3 Connect address had only just been created, and the VPC's DNS resolver still held its earlier "doesn't exist" answer. It cleared within about 10 minutes. Nothing to fix; recheck with:

```bash
t3 connect status   # good: "✓ Other devices can reach this machine · Tunnel connected"
```

If it still fails after 30 minutes, T3's [troubleshooting doc](https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-connect-troubleshooting.md) says to run `t3 connect link`, then `t3 service restart`.

## Step 5. Protect the T3 server from memory pressure

```bash
t3 service protect
```

It asks for sudo; the `ubuntu` user has passwordless sudo on Ubuntu cloud images. Two prompts:

1. **"Also protect tailscaled and ssh so you can still reach this machine under memory pressure?"** Answer **y**. It costs nothing if you never set up the [Tailscale appendix](#appendix-ssh-with-tailscale-optional), and keeps SSH reachable if you do.
2. **"Apply these settings?"** Answer **y**. It lists the systemd drop-in files it writes: memory reservations (about 3 GB in total, only enforced under pressure) and out-of-memory priorities that make the kernel kill agents before the server, Tailscale, or SSH.

The server takes its new out-of-memory priority only after `t3 service restart`; the memory reservations apply straight away. To skip the prompts, use `t3 service protect --yes`.

Half of those files live under `/etc/systemd`, on the root disk. If the instance is ever replaced, run `t3 service protect` again ([disaster-recovery.md](disaster-recovery.md)). Undo with `t3 service protect --undo`.

## Step 6. Add the workstation on your phone and computers

Sign in to the T3 app on each device with the same T3 account. The workstation appears as a new environment, but it isn't usable until you add it: tap **Add** (or **Enable**) on it on each device.

Then, in T3's **Settings → Sharing & access**, turn on **Require approval for new devices**. Without it, anyone who signs in to your T3 account gets a shell on the workstation. Approve later devices with `t3 auth connect-device approve <code>`.

## Step 7. Sign in to GitHub and Claude Code

As `ubuntu`, in a Session Manager shell. Use Session Manager rather than a T3 terminal for this: a Session Manager shell counts as activity for the idle stop, and a T3 terminal hasn't been checked.

```bash
gh auth login
```

The answers used on 2026-12-11:

| Prompt | Answer | Why |
|---|---|---|
| Where do you use GitHub? | **GitHub.com** | "Other" is for a self-hosted GitHub Enterprise server |
| Preferred protocol for Git operations? | **HTTPS** | `gh` hands Git the token; no SSH key to create and register |
| Authenticate Git with your GitHub credentials? | **Yes** | Makes `gh` Git's credential helper, so `git push` doesn't ask for a password |
| How would you like to authenticate? | **Login with a web browser** | It prints a one-time code. No browser opens on the instance: enter the code at <https://github.com/login/device> on your phone or laptop |

Check with `gh auth status`: it should show `✓ Logged in to github.com account <you>` and `Git operations protocol: https`.

Then give Git a name and email for commits. Without them, Git signs commits as `Ubuntu <ubuntu@<hostname>>`, and the hostname includes your tailnet's name. This uses your GitHub name and your private GitHub noreply address ([GitHub docs](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/setting-your-commit-email-address)), so your real email stays out of public history:

```bash
git config --global user.name "$(gh api user --jq '.name // .login')"
git config --global user.email "$(gh api user --jq '"\(.id)+\(.login)@users.noreply.github.com"')"
git config --global --get user.email   # <id>+<login>@users.noreply.github.com
```

```bash
claude auth login
```

Open the link it prints, sign in, and paste back the code if the page shows one. Check with `claude auth status`: `"loggedIn": true`.

**Sign in with the Claude account you want this box to have.** Claude Code brings in the connectors (MCP servers) set up on that claude.ai account. On the first deploy, signing in with a work account put 38 of them on the box, including that workspace's Gmail, Slack, Drive and Linear, with no further login. `claude mcp list` shows what the box can reach. To switch accounts: `claude auth logout`, then `claude auth login`.

**The Claude sign-in expires.** `claude auth status` shows `loginExpiresAt`; on the first deploy it was about 30 days after signing in. When it lapses, agents on the box stop working until someone runs `claude auth login` again, from a T3 terminal or Session Manager. Put the date in your calendar.

Both credentials land in `/home/ubuntu`, on the data volume, so they survive stop/start and instance replacement. `gh` stores its token in a plain file (`~/.config/gh/hosts.yml`), because the instance has no keyring; see [Securing the workstation](#securing-the-workstation).

## Step 8. Clone a project and run an agent

Projects go in `~/projects/<name>`. The idle stop only checks T3 threads for projects in that folder.

```bash
mkdir -p ~/projects && cd ~/projects
gh repo clone <owner>/<repo>
```

On your phone, open the project on the workstation and start a thread that runs `which node pnpm claude` and `node --version`. All of them should resolve to `~/.local/bin`. The T3 server process itself runs with a plain system `PATH`; the processes it starts get `~/.local/bin` and Node added (seen on the first deploy), and this thread is the check that agents get them too.

## Step 9. Watch the idle stop

Close every shell and leave the instance alone. About 45 minutes after the last sign of use, it stops itself. Every 5 minutes the check logs what it saw:

```bash
journalctl -u workstation-idle-shutdown.service -o cat | grep '^\[idle'
```

```text
[idle-shutdown] in use: login session
[idle-shutdown] idle for 5 of 45 minutes
```

A line like `[idle-shutdown] t3 thread list failed for /home/ubuntu/projects/<name> (exit 1): ...` means the check can't see T3 threads, so a long agent run that keeps the load low could be stopped under it. While an agent runs, the log should read `in use: T3 thread "<title>" in ...`.

The instance shows `stopped` in the console, or from the power controller's `status` action. Start it again from the phone ([ios-shortcuts.md](ios-shortcuts.md)) or the console. Spec section 4.5 lists every signal the check watches.

Before leaving a long agent run that might stop to ask for approval, hold the shutdown from your phone: `POST ?action=hold&hours=N` on the power controller.

## Securing the workstation

The workstation holds your GitHub token and your Claude sign-in, and every agent on it can use both. That is about the same as on your own laptop. The difference is who can open a shell on it:

| Way in | Who gets a shell | Lock it down |
|---|---|---|
| AWS Session Manager | Anyone who can start a session in the AWS account, as root | MFA on the account; keep the account to yourself |
| T3 Connect | Anyone signed in to your T3 account | MFA or a passkey on the T3 account, and **Require approval for new devices** ([step 6](#step-6-add-the-workstation-on-your-phone-and-computers)) on every environment |
| Tailscale SSH, only with the [appendix](#appendix-ssh-with-tailscale-optional) | Anyone on your tailnet | Don't share the tailnet, or limit SSH in its access rules |

The daily snapshots of the data volume also copy the token. Anyone in the AWS account who can make a volume from a snapshot can read it, which is one more reason the AWS account is the thing to secure.

Worth doing:

1. **Secure the three accounts above.** This matters most.
2. **Protect `main` on repos you care about** with a branch ruleset that blocks force-pushes and deletion. It limits what a leaked token or a runaway agent can do, here or on your laptop.
3. **Keep other credentials off the box.** No AWS access keys, no `.env` files with production secrets, no SSH keys to other servers. For AWS, use the instance's own role ([below](#giving-the-workstation-more-access)).
4. **Know how to revoke the GitHub sign-in:** GitHub → Settings → Applications → Authorized OAuth Apps → GitHub CLI → Revoke. That kills the token wherever it is stored, snapshots included.
5. **For repos you don't fully trust,** sign in with a fine-grained personal access token limited to those repos (`gh auth login --with-token`) instead of the browser sign-in, which reaches every repo your account can.

Not worth the effort here: fail2ban or firewall tuning (nothing listens for inbound connections), rotating tokens on a schedule (revoke on demand instead), or shorter snapshot retention (a snapshot is only as exposed as the AWS account).

## Giving the workstation more access

The steps above give the box GitHub and Claude Code. Anything else agents should reach needs its own setup.

**AWS.** Don't store AWS keys on the box. It already has an identity: the instance role, which the AWS CLI and SDKs use with no login and with short-lived credentials that rotate on their own ([IAM roles for EC2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/iam-roles-for-amazon-ec2.html)). Check with `aws sts get-caller-identity`, which shows `assumed-role/T3Workstation-...InstanceRole...`. Today the role can only read the workstation's own scripts. Two ways to give it more:

- **Grant the role what agents need (the usual choice).** List AWS managed policies in `instanceManagedPolicies`, either in `config/workstation-config.ts` or per deploy, then deploy:

  ```bash
  pnpm cdk deploy -c instanceManagedPolicies=ReadOnlyAccess
  pnpm cdk deploy -c instanceManagedPolicies=ReadOnlyAccess,AmazonS3FullAccess   # several, comma-separated
  ```

  Names are what follows `arn:aws:iam::aws:policy/` ([AWS managed policies](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/policy-list.html)). The default is none. The setting is applied on every deploy, so leaving the flag off a later deploy removes the policies again; put a lasting choice in the config file or `~/.cdk.json`. It changes only the role, not the instance, so there's no restart, and the new permissions apply to the box's existing credentials once IAM's changes spread, usually within seconds ([IAM eventual consistency](https://docs.aws.amazon.com/IAM/latest/UserGuide/troubleshoot_general.html#troubleshoot_general_eventual-consistency)). For anything narrower than a managed policy, add statements in `lib/constructs/workstation.ts`, next to the existing `addToRolePolicy` call. The box then works on its own, with no logins to keep alive. Every agent on the box gets exactly what you grant, with no MFA, so keep it narrow.
- **Other accounts.** Grant the role `sts:AssumeRole` on a role in each other account, and have that role trust the instance role. Agents then use a profile with `role_arn` and `credential_source = Ec2InstanceMetadata` in `~/.aws/config` ([AWS CLI docs](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-role.html)). Still no stored keys.
- **Sign in with IAM Identity Center when you need it:** `aws sso login --profile <p> --use-device-code --no-browser` prints a code to approve on any device ([AWS CLI SSO docs](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html)). The session expires on the schedule your Identity Center sets, so this suits access you want to approve by hand. It is not standalone.

Because IMDSv2's hop limit is 1, Docker containers on the box can't use the role. That is deliberate (spec section 3.1).

**Linear, Slack, Google, and other tools.** Agents on the box can reach everything the claude.ai account you signed in with can reach: every connector set up on that account comes with the sign-in, already connected ([step 7](#step-7-sign-in-to-github-and-claude-code)). Check with `claude mcp list`. Otherwise, add them to Claude Code yourself; Linear's setup is in its [MCP docs](https://linear.app/docs/mcp). Most connectors sign in through a browser redirect, so check that a tool has a device-code or API-key option before relying on it from a headless box.

## Getting in from your phone when something breaks

Try these in order. Each one needs less of the box to be working than the one before.

1. **T3 terminal.** In the T3 app, open a terminal on the workstation. Needs the T3 server and the T3 Connect tunnel.
2. **Session Manager from the phone.** In the [AWS Console mobile app](https://aws.amazon.com/console/mobile/), open EC2, select the instance, and start a Session Manager session; the console link from [step 2](#step-2-open-a-shell-on-the-instance) in a mobile browser also works. Run `sudo -iu ubuntu` to work as the normal user. It's cramped, but it needs only the SSM agent and works when T3 is down.
3. **Stop and start.** From the power controller's phone buttons ([ios-shortcuts.md](ios-shortcuts.md)) or the console. A stop and start clears most hangs, and the data volume keeps your work.

For a real SSH terminal on the phone instead of the AWS app, see the [Tailscale appendix](#appendix-ssh-with-tailscale-optional).

## Tearing it down

`cdk destroy` alone doesn't work and doesn't remove everything. The stack and the instance both have termination protection, so turn it off first. The data volume is kept on purpose (`RemovalPolicy.RETAIN`), and so are its snapshots and the Lambda log groups; they keep billing until you delete them. First run on 2026-12-12: about 5 minutes, and afterwards the account held nothing from the stack.

1. **Copy off anything you need.** Deleting the data volume and its snapshots loses everything on the box for good: unpushed work, T3 thread history, agent sessions.
2. **Sign the box out** (as `ubuntu`, from a T3 terminal or Session Manager):

   ```bash
   claude auth logout
   gh auth logout --hostname github.com   # also revokes this box's GitHub token on GitHub's side
   ```

   `gh` printed `✓ Revoked GitHub CLI OAuth token`, so only the box's token dies; GitHub CLI stays signed in on your other machines.
3. **Destroy the stack**, from the laptop:

   ```bash
   export AWS_PROFILE=<your-profile> AWS_REGION=us-east-1
   aws cloudformation update-termination-protection --no-enable-termination-protection --stack-name T3Workstation
   aws ec2 modify-instance-attribute --instance-id <InstanceId> --no-disable-api-termination
   pnpm cdk destroy --force -c budgetEmail=<your-email>
   ```

   It took under 2 minutes. `budgetEmail` is still required, because CDK synthesizes the app before destroying it.
4. **Delete what the stack kept:**

   ```bash
   aws ec2 delete-volume --volume-id <DataVolumeId>
   for s in $(aws ec2 describe-snapshots --owner-ids self --filters Name=volume-id,Values=<DataVolumeId> --query 'Snapshots[].SnapshotId' --output text); do
     aws ec2 delete-snapshot --snapshot-id "$s"
   done
   for g in $(aws logs describe-log-groups --log-group-name-prefix /aws/lambda/T3Workstation --query 'logGroups[].logGroupName' --output text); do
     aws logs delete-log-group --log-group-name "$g"
   done
   ```

5. **Check nothing is left:** `aws ec2 describe-volumes`, `aws ec2 describe-snapshots --owner-ids self`, `aws secretsmanager list-secrets --include-planned-deletion`, and `aws dlm get-lifecycle-policies` should show nothing from the workstation. The power controller's secret went with the stack, with no recovery window left behind.
6. **Remove the workstation in T3** (its environment on each device), and, if you used the appendix, the machine in the Tailscale admin console.
7. **Delete the phone shortcuts.** The Start, Stop and Status shortcuts point at a function URL and token that no longer exist.

The `CDKToolkit` stack stays; other CDK apps in the account use it.

## Updating the scripts later

Changing anything in `scripts/` changes the instance's user data. On the next `cdk deploy`, CloudFormation **restarts** the instance (it does not replace it, per the `UserData` row in the [AWS::EC2::Instance reference](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-instance.html)), so save your work first. CDK's diff labels the instance "may be replaced"; for a user-data change on an EBS-backed instance it is a restart. If the instance was stopped, the deploy starts it (seen on 2026-12-11). The new scripts don't run on their own after that restart: run `sudo workstation-bootstrap` to apply them.

## Appendix: SSH with Tailscale (optional)

Outside the main walkthrough. Everything above works without it: the T3 app reaches the box through T3 Connect, and Session Manager gives you a shell. Add Tailscale only if you want plain SSH, for example from a terminal app on your phone, `scp`, or an editor's remote-SSH mode. Bootstrap installs Tailscale either way; until you enroll, it does nothing.

### Enroll the workstation

No auth key needed:

```bash
sudo tailscale up --ssh
```

It prints a login link. Open it on any device, sign in to your Tailscale account, and approve the machine. Check with:

```bash
tailscale ip -4     # a 100.x.y.z address
```

After this, `ssh ubuntu@<tailscale-ip>` works from any device on your tailnet with Tailscale turned on. Tailscale SSH checks who you are by your tailnet identity, so there's no password or key to set up. Phone steps are below.

Tailscale node keys expire after 180 days by default, and an expired key drops the instance off your tailnet. In the Tailscale admin console, open the machine's menu and choose **Disable key expiry** ([Tailscale docs](https://tailscale.com/kb/1028/key-expiry)). Session Manager still works if you forget.

### SSH from the phone

Tested 2026-12-11 with Termius on an iPhone. Needs `tailscaled` and `sshd`, which [step 5](#step-5-protect-the-t3-server-from-memory-pressure) protects from the out-of-memory killer, but not T3.

1. Install the Tailscale app, sign in to the same tailnet as the box, and turn it on. Leave it on whenever you SSH: the box's `100.x.y.z` address is reachable only over the tailnet. In the app's machine list, copy the workstation's IPv4 address. The IP works whether or not MagicDNS is on; the machine name works too if it is.
2. Install [Termius](https://termius.com/) (the free tier is enough). You don't need a Termius account; skip its sign-in.
3. In Termius, add a new host. Address: the `100.x.y.z` IP. Username: `ubuntu`. Leave the password and key empty. Save.
4. Tap the host to connect, and accept the host key the first time. If your tailnet's access rules use check mode, the terminal prints a link to approve first. Run `whoami`; it prints `ubuntu`.

Any SSH app works the same way (Blink, for example). An SSH session shows up as a login session, which the idle stop counts as activity.

### Caveats

- **Another account to secure.** Anyone on your tailnet can SSH in; see [Securing the workstation](#securing-the-workstation).
- **Instance replacement logs Tailscale out.** Its identity lives on the root disk (`/var/lib/tailscale`), not the data volume. After [disaster-recovery.md section 3](disaster-recovery.md#3-replace-the-instance), run `sudo tailscale up --ssh` again and remove the old machine in the admin console. Copying the state or storing an auth key isn't worth it: auth keys expire after at most 90 days, and two machines with one identity conflict (spec section 5.1).
- **Teardown:** remove the machine in the Tailscale admin console, at [login.tailscale.com/admin/machines](https://login.tailscale.com/admin/machines): the machine's **⋯** menu, then **Remove**. The Tailscale phone app can't remove other machines; open the admin console in the phone's browser instead.
