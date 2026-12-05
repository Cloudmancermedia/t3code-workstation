#!/usr/bin/env bash
# Installs the systemd timer that runs idle-shutdown.sh every 5 minutes.
set -euo pipefail

IDLE_MINUTES="${IDLE_MINUTES:?IDLE_MINUTES is required}"
HOLD_TAG_KEY="${HOLD_TAG_KEY:?HOLD_TAG_KEY is required}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
NAME=workstation-idle-shutdown

mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/$NAME.service" <<UNIT
[Unit]
Description=Stop the workstation after ${IDLE_MINUTES} idle minutes

[Service]
Type=oneshot
Environment=IDLE_MINUTES=${IDLE_MINUTES}
Environment=HOLD_TAG_KEY=${HOLD_TAG_KEY}
ExecStart=/bin/bash /opt/workstation/idle-shutdown.sh
UNIT

cat > "$UNIT_DIR/$NAME.timer" <<UNIT
[Unit]
Description=Check for an idle workstation every 5 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now "$NAME.timer"
