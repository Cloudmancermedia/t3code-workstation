# Option B: cloud workstation setup after deploy

What to do once `cdk deploy` finishes. For the no-cloud alternative, see [Option A](local-host-setup.md). Bootstrap handles the machine itself; the steps here need your sign-in, so they stay manual.

## 1. Check the bootstrap finished

Connect through Session Manager (needs the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) for the AWS CLI):

```bash
aws ssm start-session --region us-east-1 --target <InstanceId>
```

Then:

```bash
sudo tail -n 50 /var/log/workstation-bootstrap.log
cat /var/lib/workstation/bootstrap-complete   # timestamp when bootstrap finished
findmnt /home/ubuntu                          # must show the data volume, not the root disk
```

If bootstrap failed partway, fix the cause and run `sudo workstation-bootstrap`. Every step is safe to repeat.

## 2. Enroll Tailscale

```bash
sudo tailscale up --ssh
```

Open the printed link and sign in. After this, `ssh ubuntu@<hostname>` works from any device on your tailnet, and you no longer need Session Manager.

Tailscale node keys expire after 180 days by default, and an expired key drops the instance off your tailnet. In the Tailscale admin console, open the machine's menu and choose **Disable key expiry** ([Tailscale docs](https://tailscale.com/kb/1028/key-expiry)). Session Manager still works if you forget.

## 3. Sign in to GitHub and Claude Code

As `ubuntu` (over Tailscale SSH, or `sudo -iu ubuntu` in a Session Manager shell):

```bash
gh auth login
claude auth login
```

Both credentials land in `/home/ubuntu`, on the data volume, so they survive stop/start and instance replacement.

## 4. T3 Code

Bootstrap installs the `t3` binary. Enrolling needs your T3 sign-in, so it stays manual. As `ubuntu`, over Tailscale SSH or `sudo -iu ubuntu` in a Session Manager shell:

```bash
command -v t3 || export PATH="$HOME/.local/bin:$PATH"   # the Linux installer puts t3 here
t3 up --connect --no-lan --headless              # T3 Connect + background service; open the printed URL and code
t3 service protect                               # keeps agents from starving the server of memory; asks for sudo
t3 status
```

The background service keeps the `PATH` of the shell that installed it. Bootstrap links `node`, `npm`, `npx`, `corepack`, and `pnpm` into `~/.local/bin`, which stays valid across Node upgrades; check with `systemctl --user cat` on the T3 unit that `~/.local/bin` is in its `PATH`.

Then turn on "Require approval for new devices" and approve each phone or computer with `t3 auth connect-device approve <code>`. Sign in to T3 on those devices with the same account; the workstation shows up as an environment, as in [Option A step 5](local-host-setup.md#step-5-a-second-computer). Spec section 5.2 has the reasons for each flag.

## 5. Where projects go, and the idle stop

Clone projects into `~/projects/<name>`. The instance stops itself after 45 minutes with no sign of use, and it only checks T3 threads in projects under `~/projects`; spec section 4.5 lists every signal it watches. Before leaving a long agent run that might stop to ask for approval, hold the shutdown from your phone (`POST ?action=hold&hours=N` on the power controller).

To watch the idle check:

```bash
systemctl list-timers workstation-idle-shutdown.timer
journalctl -u workstation-idle-shutdown.service -n 20
```

## Updating the scripts later

Changing anything in `scripts/` changes the instance's user data. On the next `cdk deploy`, CloudFormation **restarts** the instance (it does not replace it), so save your work first. The new scripts don't run on their own after that restart; run `sudo workstation-bootstrap` to apply them.
