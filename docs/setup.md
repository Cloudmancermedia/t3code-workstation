# Setup after deploy

What to do once `cdk deploy` finishes. Bootstrap handles the machine itself; the steps here need your sign-in, so they stay manual.

## 1. Check the bootstrap finished

Connect through Session Manager (needs the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) for the AWS CLI):

```bash
aws ssm start-session --profile blk --region us-east-1 --target <InstanceId>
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

Phase 3 adds the T3 Code install and T3 Connect enrollment (`t3 up --connect --no-lan --headless`). See spec section 5.2.

## Updating the scripts later

Changing anything in `scripts/` changes the instance's user data. On the next `cdk deploy`, CloudFormation **restarts** the instance (it does not replace it), so save your work first. The new scripts don't run on their own after that restart; run `sudo workstation-bootstrap` to apply them.
