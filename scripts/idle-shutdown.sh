#!/usr/bin/env bash
# Stops the instance after IDLE_MINUTES with no sign of use. A systemd timer runs it every
# 5 minutes as root. The instance's shutdown behaviour is "stop", so poweroff stops it and
# keeps both volumes.
#
# Any of these counts as use, and resets the idle clock:
#   - a T3 thread that is running, has background tasks, or was updated inside the window,
#     for each project directory under PROJECTS_DIR (an update counts from its own time)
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
# The macOS installer uses ~/.t3/bin, the Linux one ~/.local/bin. Take whichever exists.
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

# Prints "<epoch> <reason>" when the instance is in use, or nothing. The epoch is when it was
# last in use: now, except for a thread that only counts because of its updatedAt, which
# starts the idle clock at that update rather than at each check that sees it.
activity() {
  local raw until load5 dir out err rc kind when title recent_when=0 recent_reason=""

  raw="$(imds_tag "$HOLD_TAG_KEY" || true)"
  if [ -n "$raw" ]; then
    until="$(iso_to_epoch "$raw" || true)"
    if [ -n "$until" ] && [ "$until" -gt "$NOW" ]; then
      echo "$NOW shutdown hold until $raw"
      return
    fi
  fi

  if [ -n "$(loginctl list-sessions --no-legend 2>/dev/null)" ]; then
    echo "$NOW login session"
    return
  fi
  # -f: pgrep -x compares against the kernel's 15-character process name, "ssm-session-wor".
  if pgrep -f ssm-session-worker >/dev/null 2>&1; then
    echo "$NOW Session Manager shell"
    return
  fi

  read -r _ load5 _ < "$LOADAVG_FILE"
  if awk -v l="$load5" -v t="$LOAD_THRESHOLD" 'BEGIN { exit !(l >= t) }'; then
    echo "$NOW load average $load5"
    return
  fi

  [ -d "$PROJECTS_DIR" ] || return 0
  [ -x "$T3_BIN" ] || command -v "$T3_BIN" >/dev/null 2>&1 || return 0
  err="$(mktemp)"
  for dir in "$PROJECTS_DIR"/*/; do
    [ -d "$dir" ] || continue
    dir="${dir%/}"
    # A failed query isn't activity, but it is logged: a T3 server the root-run check can't
    # reach looks exactly like an idle one.
    rc=0
    out="$(runuser -u "$T3_USER" -- "$T3_BIN" thread list --json --project "$dir" 2>"$err")" || rc=$?
    if [ "$rc" -ne 0 ]; then
      log "t3 thread list failed for $dir (exit $rc): $(head -n 1 "$err")" >&2
      continue
    fi
    # One timestamp jq can't parse drops that thread's updatedAt, not the whole list.
    IFS=$'\t' read -r kind when title < <(jq -r --argjson cutoff "$cutoff" '
        def name: .title // .threadId // "?";
        def ts: try ((.updatedAt // empty) | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 | floor) catch empty;
        [.[] | select(.status == "running" or ((.pendingBackgroundTasks // []) | length > 0))] as $live
        | if ($live | length) > 0 then "live\t0\t\($live[0] | name)"
          else ([.[] | {t: ts, n: name} | select(.t > $cutoff)] | max_by(.t)) as $r
            | if $r then "recent\t\($r.t)\t\($r.n)" else empty end
          end' <<< "$out" 2>/dev/null) || true
    case "${kind:-}" in
      live)
        rm -f "$err"
        echo "$NOW T3 thread \"$title\" in $dir"
        return ;;
      recent)
        if [ "$when" -gt "$recent_when" ]; then
          recent_when="$when"
          recent_reason="T3 thread \"$title\" in $dir, updated $(( (NOW - when) / 60 )) minutes ago"
        fi ;;
    esac
    kind=""
  done
  rm -f "$err"
  [ -z "$recent_reason" ] || echo "$recent_when $recent_reason"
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

found="$(activity)"
if [ -n "$found" ] || [ ! -s "$STATE_FILE" ]; then
  when="${found%% *}"
  when="${when:-$NOW}"
  # Never move the clock back: an older thread update doesn't undo a later login.
  if [ -s "$STATE_FILE" ] && [ "$(cat "$STATE_FILE")" -gt "$when" ]; then
    when="$(cat "$STATE_FILE")"
  fi
  mkdir -p "$(dirname "$STATE_FILE")"
  echo "$when" > "$STATE_FILE"
  [ -n "$found" ] && log "in use: ${found#* }"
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
