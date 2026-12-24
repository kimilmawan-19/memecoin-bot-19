#!/usr/bin/env bash
# Linux port of the Windows runtime trio, semantics preserved 1:1:
#   ensure-stream-loop.ps1 (watchdog) -> replaced by systemd Restart=always
#   run-helius-stream-loop.ps1       -> this file (loop, marker, backoff)
#   run-helius-stream.ps1 / reconcile wrappers -> folded into the node calls
# Preserved: accept-gap before every iteration; iteration logs named
# stream-loop-<utc>-iter<k>.log; stop-marker with UTC-day auto-expiry for
# credit-cap/max-restarts (others persist for a human); terminal-pattern
# detection; restart backoff base 60s doubling capped 900s; three sub-minute
# failures stop for review; MaxRestarts budget; clean exit(0) ends the loop.
# The marker wait is an internal sleep loop: systemd would otherwise re-probe
# a stopped pipeline every RestartSec, exactly what the marker must prevent.
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
STATE_PATH="${STATE_PATH:-$REPO/data/helius-discovery-cursors-stream.json}"
LOG_DIR="${LOG_DIR:-$REPO/data/stream-loop}"
MARKER="$LOG_DIR/loop-stop.json"
MAX_RESTARTS="${MAX_RESTARTS:-50}"
RESTART_DELAY="${RESTART_DELAY:-60}"

# live stream args — keep 1:1 with the laptop watchdog defaults
STREAM_ARGS=(src/helius-stream.ts
  --max-gap-slots 1800 --max-gap-credits 20000 --page-limit 500
  --audit-interval-minutes 180 --audit-slots 100 --audit-lag-slots 32
  --audit-max-credits 5000 --scope graduated --daily-credit-cap 45000
  --max-consecutive-discards 25 --keepalive-seconds 240
  --max-reconnect-attempts 10 --backup-connections 0
  --status-interval-seconds 900 --skip-program-catalog --state-path "$STATE_PATH")
RECONCILE_ARGS=(src/helius-reconcile.ts --max-slots 10000 --max-credits 100000
  --page-limit 500 --accept-gap --state-path "$STATE_PATH")

cd "$REPO"
mkdir -p "$LOG_DIR"

marker_reason() {
  [ -f "$MARKER" ] && sed -n 's/.*"reason":"\([^"]*\)".*/\1/p' "$MARKER"
}
marker_active() {
  [ -f "$MARKER" ] || return 1
  local reason at mday nday
  reason=$(marker_reason)
  at=$(sed -n 's/.*"at":"\([^"]*\)".*/\1/p' "$MARKER")
  [ -n "$reason" ] && [ -n "$at" ] || return 1
  case "$reason" in
    credit-cap|max-restarts)
      mday=$(date -u -d "$at" +%F 2>/dev/null) || return 0   # unparseable: stay active
      nday=$(date -u +%F)
      [ "$mday" = "$nday" ]                                   # expires next UTC day
      ;;
    *) return 0 ;;                                            # manual-review markers persist
  esac
}
set_marker() { printf '{"reason":"%s","at":"%s"}\n' "$1" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$MARKER"; }

# Never print the key; existence is the only check.
if [ -z "${HELIUS_API_KEY:-}" ]; then
  echo "LOOP: HELIUS_API_KEY is not set — create ~/.config/memecoin-bot/helius.env first"; exit 1
fi
NODE_MAJ=$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null) || { echo "LOOP: node not found at $NODE"; exit 1; }
[ "$NODE_MAJ" -ge 24 ] || { echo "LOOP: Node.js 24 or newer is required (found $NODE_MAJ)"; exit 1; }

detect_terminal() {
  local f="$1"
  grep -Eq 'credit cap reached' "$f" && { echo credit-cap; return; }
  grep -Eq 'audit mismatch' "$f" && { echo audit-mismatch; return; }
  grep -Eq 'stale local lock|already running' "$f" && { echo stale-lock; return; }
  grep -Eq 'Node\.js 24' "$f" && { echo node-version; return; }
  echo ''
}

while marker_active; do
  echo "LOOP: stop marker active (reason=$(marker_reason)); waiting — auto-clear at UTC rollover or human deletion of $MARKER"
  sleep 300
done
rm -f "$MARKER"   # expired auto-clear marker (or none at all)

iteration=0
fast=0
while true; do
  iteration=$((iteration + 1))
  if [ "$iteration" -gt "$MAX_RESTARTS" ]; then
    echo "LOOP: reached MaxRestarts ($MAX_RESTARTS); giving up - human review required."
    set_marker max-restarts; exit 1
  fi

  stamp=$(date -u +%Y%m%d-%H%M%S)
  log="$LOG_DIR/stream-loop-$stamp-iter$iteration.log"
  started=$(date +%s)
  echo "LOOP: iteration $iteration starting; log: $log"

  # Step 1: record any downtime gap as an accepted skip before (re)starting.
  if ! "$NODE" "${RECONCILE_ARGS[@]}" >>"$log" 2>&1; then
    code=$(detect_terminal "$log")
    if [ -n "$code" ]; then
      echo "LOOP: accept-gap failed terminally ($code). Not restarting."
      set_marker "$code"; exit 1
    fi
    penalty=1
    [ "$fast" -gt 0 ] && penalty=$(( 2 ** fast > 8 ? 8 : 2 ** fast ))
    wait=$(( RESTART_DELAY * penalty )); [ "$wait" -gt 900 ] && wait=900
    echo "LOOP: accept-gap failed (transient?); stream skipped this iteration, retrying in ${wait}s."
    sleep "$wait"; continue
  fi

  # Step 2: run the stream; output appended to the same iteration log.
  "$NODE" "${STREAM_ARGS[@]}" >>"$log" 2>&1
  ex=$?
  elapsed=$(( $(date +%s) - started ))

  if [ "$ex" -eq 0 ]; then
    echo "LOOP: stream stopped cleanly after ${elapsed}s (runtime budget exhausted). Loop done."
    rm -f "$MARKER"; exit 0
  fi
  if [ "$ex" -eq 2 ]; then
    echo "LOOP: stream rejected its configuration (exit 2) - terminal, no restart."
    set_marker config; exit 1
  fi
  code=$(detect_terminal "$log")
  if [ -n "$code" ]; then
    echo "LOOP: terminal condition detected ($code). Not restarting - human review required."
    set_marker "$code"; exit 1
  fi

  if [ "$elapsed" -lt 60 ]; then fast=$((fast + 1)); else fast=0; fi
  if [ "$fast" -ge 3 ]; then
    echo "LOOP: stream failed within a minute three times in a row - stopping for human review."
    set_marker repeated-fast-failure; exit 1
  fi
  factor=1
  [ "$fast" -gt 0 ] && factor=$(( 2 ** fast > 8 ? 8 : 2 ** fast ))
  wait=$(( RESTART_DELAY * factor )); [ "$wait" -gt 900 ] && wait=900
  echo "LOOP: stream died (exit $ex after ${elapsed}s). Restart in ${wait}s, $((MAX_RESTARTS - iteration)) restart(s) left."
  sleep "$wait"
done
