#!/usr/bin/env bash
# Stops the instance after IDLE_MINUTES with no sign of use. A systemd timer runs it every
# 5 minutes as root. The instance's shutdown behaviour is "stop", so poweroff stops it and
# keeps both volumes.
#
# Any of these counts as use, and resets the idle clock:
#   - a T3 thread that is running, has background tasks, or was updated inside the window,
#     for each project directory under PROJECTS_DIR
#   - a logind session, or a Session Manager shell
#   - a 5-minute load average at or above LOAD_THRESHOLD
#   - a shutdown hold tag (the power controller's `hold` action) that is still in the future
#
# The clock lives in /run, which is empty after every boot, so a fresh boot always gets a
# full IDLE_MINUTES before it can stop.
set -euo pipefail

IDLE_MINUTES="${IDLE_MINUTES:?IDLE_MINUTES is required (0 turns the idle shutdown off)}"
HOLD_TAG_KEY="${HOLD_TAG_KEY:?HOLD_TAG_KEY is required}"
T3_USER="${T3_USER:-ubuntu}"
# T3 0.1.13 installed to ~/.t3/bin on macOS; earlier notes say ~/.local/bin. Take whichever exists.
if [ -z "${T3_BIN:-}" ]; then
  T3_BIN=/home/$T3_USER/.t3/bin/t3
  [ -x "$T3_BIN" ] || T3_BIN=/home/$T3_USER/.local/bin/t3
fi
PROJECTS_DIR="${PROJECTS_DIR:-/home/$T3_USER/projects}"
STATE_FILE="${STATE_FILE:-/run/workstation/idle-last-active}"
LOADAVG_FILE="${LOADAVG_FILE:-/proc/loadavg}"
LOAD_THRESHOLD="${LOAD_THRESHOLD:-0.5}"
NOW="${NOW:-$(date +%s)}"
IMDS=http://169.254.169.254/latest

log() { echo "[idle-shutdown] $*"; }

if [ "$IDLE_MINUTES" -eq 0 ]; then
  exit 0
fi
cutoff=$((NOW - IDLE_MINUTES * 60))

# Prints the reason the instance is in use, or nothing.
activity() {
  local raw until load5 dir reason

  raw="$(imds_tag "$HOLD_TAG_KEY" || true)"
  if [ -n "$raw" ]; then
    until="$(iso_to_epoch "$raw" || true)"
    if [ -n "$until" ] && [ "$until" -gt "$NOW" ]; then
      echo "shutdown hold until $raw"
      return
    fi
  fi

  if [ -n "$(loginctl list-sessions --no-legend 2>/dev/null)" ]; then
    echo "login session"
    return
  fi
  if pgrep -x ssm-session-worker >/dev/null 2>&1; then
    echo "Session Manager shell"
    return
  fi

  read -r _ load5 _ < "$LOADAVG_FILE"
  if awk -v l="$load5" -v t="$LOAD_THRESHOLD" 'BEGIN { exit !(l >= t) }'; then
    echo "load average $load5"
    return
  fi

  [ -d "$PROJECTS_DIR" ] || return 0
  for dir in "$PROJECTS_DIR"/*/; do
    [ -d "$dir" ] || continue
    dir="${dir%/}"
    # A directory T3 doesn't know, or a T3 server that isn't up, isn't activity.
    reason="$(runuser -u "$T3_USER" -- "$T3_BIN" thread list --json --project "$dir" 2>/dev/null \
      | jq -r --argjson cutoff "$cutoff" '
          [.[] | select(
            .status == "running"
            or ((.pendingBackgroundTasks // []) | length > 0)
            or ((.updatedAt // "1970-01-01T00:00:00Z") | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) > $cutoff
          )] | if length > 0 then "T3 thread \"\(.[0].title // .[0].threadId // "?")\"" else empty end' \
      2>/dev/null || true)"
    if [ -n "$reason" ]; then
      echo "$reason in $dir"
      return
    fi
  done
}

# Reads an instance tag through IMDSv2. Fails when the tag is absent.
imds_tag() {
  local token
  token="$(curl -fsS -m 2 -X PUT "$IMDS/api/token" -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')" || return 1
  curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $token" "$IMDS/meta-data/tags/instance/$1"
}

iso_to_epoch() {
  jq -nr --arg t "$1" '$t | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601' 2>/dev/null
}

reason="$(activity)"
if [ -n "$reason" ] || [ ! -s "$STATE_FILE" ]; then
  mkdir -p "$(dirname "$STATE_FILE")"
  echo "$NOW" > "$STATE_FILE"
  [ -n "$reason" ] && log "in use: $reason"
  exit 0
fi

last="$(cat "$STATE_FILE")"
idle_for=$(( (NOW - last) / 60 ))
if [ "$last" -gt "$cutoff" ]; then
  log "idle for ${idle_for} of ${IDLE_MINUTES} minutes"
  exit 0
fi

log "idle for ${idle_for} minutes; stopping the instance"
systemctl poweroff
