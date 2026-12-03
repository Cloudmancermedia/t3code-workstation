#!/usr/bin/env bash
# Installs Tailscale with the official installer. Enrollment is manual (`sudo tailscale up --ssh`)
# because it needs a browser sign-in; the machine identity in /var/lib/tailscale stays on the root disk.
set -euo pipefail

if ! command -v tailscale >/dev/null; then
  echo "[configure-tailscale] installing Tailscale"
  curl -fsSL https://tailscale.com/install.sh | sh
fi
systemctl enable --now tailscaled

if [ "$(tailscale status --json 2>/dev/null | jq -r .BackendState)" = "Running" ]; then
  echo "[configure-tailscale] already enrolled"
else
  echo "[configure-tailscale] not enrolled yet: run 'sudo tailscale up --ssh'"
fi
