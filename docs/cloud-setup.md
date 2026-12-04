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

## 3. Sign in to GitHub and Claude Code

As `ubuntu` (over Tailscale SSH, or `sudo -iu ubuntu` in a Session Manager shell):

```bash
gh auth login
claude auth login
```

Both credentials land in `/home/ubuntu`, on the data volume, so they survive stop/start and instance replacement.

## 4. T3 Code

Phase 3 will script this. Until then, as `ubuntu` over Tailscale SSH:

```bash
curl -fsSL https://t3.codes/install.sh | sh     # installs t3 under your home directory, on the data volume
t3 up --connect --no-lan --headless              # T3 Connect + background service; open the printed URL and code
t3 service protect                               # keeps agents from starving the server of memory; asks for sudo
t3 status
```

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
