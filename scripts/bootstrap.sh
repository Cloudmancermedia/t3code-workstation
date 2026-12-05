#!/usr/bin/env bash
# First-boot setup for the T3 Code workstation. Run as root by EC2 user data.
# Every step is idempotent, so it is safe to re-run with `sudo workstation-bootstrap`.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
export VOLUME_ID="${VOLUME_ID:?VOLUME_ID is required}"
export IDLE_MINUTES="${IDLE_MINUTES:?IDLE_MINUTES is required}"
export HOLD_TAG_KEY="${HOLD_TAG_KEY:?HOLD_TAG_KEY is required}"
export DEBIAN_FRONTEND=noninteractive

log() { echo "[bootstrap] $*"; }

log "mounting the data volume"
bash "$HERE/mount-storage.sh"

log "configuring the system"
bash "$HERE/install-system.sh"

log "installing Tailscale"
bash "$HERE/configure-tailscale.sh"

# T3 Code's background service is a systemd user service; lingering starts it at boot.
# The linger flag lives on the root disk, so set it on every new instance.
loginctl enable-linger ubuntu

log "installing the idle shutdown (${IDLE_MINUTES} minutes; 0 means off)"
bash "$HERE/install-idle-shutdown.sh"

log "installing user tools"
sudo -u ubuntu -H bash "$HERE/install-user-tools.sh"

# Re-runs the current user data, which re-downloads the scripts and runs this file again.
cat > /usr/local/sbin/workstation-bootstrap <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
token="$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')"
curl -fsS -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/user-data | bash
EOF
chmod 755 /usr/local/sbin/workstation-bootstrap

mkdir -p /var/lib/workstation
date -u +%Y-%m-%dT%H:%M:%SZ > /var/lib/workstation/bootstrap-complete
log "done. Next: sudo tailscale up --ssh, then T3 Connect, GitHub, and Claude Code (docs/cloud-setup.md steps 4-8)"
