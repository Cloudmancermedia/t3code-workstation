# Disaster recovery

Everything that matters lives on the data volume (`/home/ubuntu`): code, credentials, T3 state, agent history. The root disk can always be rebuilt from `scripts/`. Pick the case that matches what broke.

Sections 1–3 were run against the first deployed stack on 2026-12-11 and 2026-12-12; [first-deploy-log.md](first-deploy-log.md) has the timeline. Section 4 hasn't been run.

Set these once per shell:

```bash
export AWS_PROFILE=<your-profile> AWS_REGION=us-east-1
INSTANCE=<InstanceId output>
VOLUME=<DataVolumeId output>
```

## 1. The instance is up but something is wrong

Bootstrap is idempotent. Connect through Session Manager and run it again:

```bash
aws ssm start-session --target "$INSTANCE"
sudo workstation-bootstrap
```

If you use Tailscale and it lost its identity, re-enroll with `sudo tailscale up --ssh` ([cloud-setup.md step 4](cloud-setup.md#step-4-optional-enroll-tailscale-for-ssh)).

## 2. Get a file back from a snapshot

DLM keeps 7 daily snapshots of the data volume. Restore into a second, temporary volume and copy what you need; the real volume and the stack stay untouched.

```bash
# Newest first
aws ec2 describe-snapshots --owner-ids self --filters Name=volume-id,Values="$VOLUME" \
  --query 'reverse(sort_by(Snapshots,&StartTime))[].[SnapshotId,StartTime]' --output text

AZ=$(aws ec2 describe-volumes --volume-ids "$VOLUME" --query 'Volumes[0].AvailabilityZone' --output text)
RESTORE=$(aws ec2 create-volume --snapshot-id <SnapshotId> --availability-zone "$AZ" \
  --volume-type gp3 --query VolumeId --output text)
aws ec2 wait volume-available --volume-ids "$RESTORE"
aws ec2 attach-volume --volume-id "$RESTORE" --instance-id "$INSTANCE" --device /dev/sdg
```

Use `/dev/sdg`: the data volume already holds `/dev/sdf`, and AWS refuses a second attachment there (`Attachment point /dev/sdf is already in use`, first run 2026-12-12).

On the instance, mount it read-only. The device link can take a few seconds to appear after the attach. Its name carries the volume ID without the dash:

```bash
sudo mkdir -p /mnt/restore
sudo mount -o ro,noload /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol<id-without-dash> /mnt/restore
cp -a /mnt/restore/projects/<what-you-need> ~/projects/
sudo umount /mnt/restore
```

`noload` skips the ext4 journal replay that a read-only mount would otherwise refuse. Then clean up, because a forgotten volume bills every month:

```bash
aws ec2 detach-volume --volume-id "$RESTORE"
aws ec2 wait volume-available --volume-ids "$RESTORE"
aws ec2 delete-volume --volume-id "$RESTORE"
```

## 3. Replace the instance

Needed for an AMI change, or when the instance itself is lost. CloudFormation can't move the data volume on its own (spec section 3.1): it attaches the volume to the new instance before it detaches it from the old one. So detach it first.

1. Stop the instance and wait: `aws ec2 stop-instances --instance-ids "$INSTANCE" && aws ec2 wait instance-stopped --instance-ids "$INSTANCE"`. The phone's Stop shortcut works too; run the `wait` either way.
2. Detach the data volume: `aws ec2 detach-volume --volume-id "$VOLUME"`, then `aws ec2 wait volume-available --volume-ids "$VOLUME"`.
3. Turn off termination protection, which otherwise blocks the replacement: `aws ec2 modify-instance-attribute --instance-id "$INSTANCE" --no-disable-api-termination`.
4. Make the change (for example, a new `amiId` in `config/workstation-config.ts`; the current Ubuntu image is `aws ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id`), run `pnpm cdk diff`, and confirm it replaces the instance and the volume attachment, and nothing else. Deploy with the same `-c` flags as before, including `instanceManagedPolicies` if you use it, or the deploy removes those policies. The deploy also repoints the power controller at the new instance, which `cdk diff` doesn't show, so the phone buttons keep working. The new instance has termination protection on again. The `InstanceId` output changes; the data volume's ID doesn't.
5. The new instance boots, attaches the volume, and runs bootstrap, which finds the existing filesystem and mounts it. On the first run, bootstrap took under a minute, because the user tools are on the data volume. Check with `cloud-init status` (wait for `status: done`) and `findmnt /home/ubuntu` over Session Manager.
6. If you use Tailscale, re-enroll it (`sudo tailscale up --ssh`), then remove the old machine from the Tailscale admin console. The new instance comes up logged out of Tailscale.
7. Run `t3 service protect --yes` again as `ubuntu`, then `t3 service restart`. Half of its drop-ins live under `/etc/systemd`, on the root disk, so a new instance doesn't have them, and the server takes its out-of-memory priority only after a restart.
8. Open T3 on your phone. The T3 Connect identity lives in `~/.t3` on the data volume, so the workstation comes back without re-enrolling (`t3 connect status` was reachable straight away on the first run). GitHub, Claude and the Git config also live on the data volume and carry over. If T3 doesn't reconnect, run [cloud-setup.md step 5](cloud-setup.md#step-5-sign-in-to-t3-connect) again.

CloudFormation deletes the old, already-detached volume attachment without an error (seen 2026-12-12).

## 4. The data volume is lost

Create a volume from the newest snapshot (section 2), then follow section 3 with one change: the stack owns the data volume, so the restored volume has to be swapped in by hand or imported. Work this out the first time it's needed rather than now; a lost EBS volume is rare, and the snapshots are the part that has to exist.

## What never to do

- Run two instances from copies of the same data volume. They would share the T3 Connect identity in `~/.t3`, and both would answer as the same workstation.
- Leave a restore volume attached or lying around. Check `aws ec2 describe-volumes --filters Name=status,Values=available` after any restore.
