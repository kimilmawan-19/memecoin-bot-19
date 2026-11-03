#!/usr/bin/env bash
# Port of scripts/run-harvest.ps1. Public GeckoTerminal only; idempotent.
# The Windows fallback-log dance was for OneDrive locks and is unnecessary on ext4.
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
cd "$REPO"
mkdir -p data
JOURNAL="${JOURNAL_PATH:-data/discovered-events.jsonl}"
LOG=data/harvest.log
echo "--- $(date -Is) harvest start (journal: $JOURNAL) ---" >> "$LOG"
ARGS=(src/harvest-candles.ts --journal-path "$JOURNAL" --candles-dir data/candles
  --requests-per-minute "${HARVEST_RPM:-25}" --deadline-minutes "${HARVEST_DEADLINE_MINUTES:-150}")
[ -n "${HARVEST_PRIORITY:-}" ] && ARGS+=(--priority "$HARVEST_PRIORITY")
"$NODE" "${ARGS[@]}" >> "$LOG" 2>&1
ex=$?
echo "--- done exit=$ex ---" >> "$LOG"
exit $ex
