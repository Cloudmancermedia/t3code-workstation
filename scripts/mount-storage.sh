#!/usr/bin/env bash
# Mounts the retained data volume at /home/ubuntu.
# Formats the volume only when blkid finds nothing on it and its first MiB is all zeros,
# so it never touches an existing filesystem or data blkid doesn't recognise.
# Safe to run on every boot and after instance replacement.
set -euo pipefail

VOLUME_ID="${VOLUME_ID:?VOLUME_ID is required}"
# Nitro instances expose EBS volumes as NVMe devices whose by-id name carries the volume ID.
DEVICE="${DEVICE:-/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${VOLUME_ID//-/}}"
MOUNT_POINT="${MOUNT_POINT:-/home/ubuntu}"
FSTAB="${FSTAB:-/etc/fstab}"
DROPIN_DIR="${DROPIN_DIR:-/etc/systemd/system/user@1000.service.d}"
WAIT_SECONDS="${WAIT_SECONDS:-600}"
LABEL=workstation-home

if [ "${1:-}" = "--print-device" ]; then
  echo "$DEVICE"
  exit 0
fi

log() { echo "[mount-storage] $*"; }

# The volume attachment is created after the instance, so the device can lag behind boot.
waited=0
while [ ! -e "$DEVICE" ]; do
  if [ "$waited" -ge "$WAIT_SECONDS" ]; then
    log "device $DEVICE did not appear after ${WAIT_SECONDS}s"
    exit 1
  fi
  sleep 5
  waited=$((waited + 5))
done

# blkid -p exits 0 when it finds a filesystem or partition table, 2 when it finds nothing.
set +e
blkid -p "$DEVICE" >/dev/null 2>&1
probe=$?
set -e

case "$probe" in
  0)
    log "existing filesystem found on $DEVICE; not formatting"
    ;;
  2)
    # A new EBS volume reads as zeros. Anything else is data we can't name, so leave it alone.
    if ! cmp -s -n 1048576 "$DEVICE" /dev/zero; then
      log "blkid found nothing on $DEVICE, but it is not blank; refusing to format"
      exit 1
    fi
    log "no filesystem on $DEVICE; formatting and seeding from $MOUNT_POINT"
    mkfs.ext4 -L "$LABEL" "$DEVICE"
    seed="$(mktemp -d)"
    mount "$DEVICE" "$seed"
    cp -a "$MOUNT_POINT"/. "$seed"/
    umount "$seed"
    rmdir "$seed"
    ;;
  *)
    log "blkid exited $probe for $DEVICE; refusing to continue"
    exit 1
    ;;
esac

uuid="$(blkid -s UUID -o value "$DEVICE")"
if [ -z "$uuid" ]; then
  log "could not read the filesystem UUID of $DEVICE"
  exit 1
fi

# Replace any earlier entry for the mount point, keep everything else.
# nofail lets the instance boot without the volume; the drop-in below then keeps T3 Code down.
entry="UUID=$uuid $MOUNT_POINT ext4 defaults,nofail,x-systemd.device-timeout=5min 0 2"
tmp="$(mktemp)"
grep -v -E "^[^#[:space:]]+[[:space:]]+${MOUNT_POINT}[[:space:]]" "$FSTAB" > "$tmp" || true
echo "$entry" >> "$tmp"
cat "$tmp" > "$FSTAB"
rm -f "$tmp"

# T3 Code runs as a systemd user service; never start the user manager on an unmounted home.
mkdir -p "$DROPIN_DIR"
cat > "$DROPIN_DIR/require-home-mount.conf" <<EOF
[Unit]
RequiresMountsFor=$MOUNT_POINT
EOF
systemctl daemon-reload

if mountpoint -q "$MOUNT_POINT"; then
  log "$MOUNT_POINT already mounted"
else
  mount "$MOUNT_POINT"
  log "mounted $DEVICE at $MOUNT_POINT"
fi
