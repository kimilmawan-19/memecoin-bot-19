#!/usr/bin/env bash
# Port of scripts/run-refresh-facts.ps1. Public RPC + GeckoTerminal only;
# never touches Helius and needs no API key. Urgent-first budget order is
# built into selectPendingTargets (src/enrichment/mint-facts.ts).
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
cd "$REPO"
mkdir -p data
JOURNAL="${JOURNAL_PATH:-data/discovered-events.jsonl}"
FACTS="${FACTS_PATH:-data/mint-facts.jsonl}"
LOG=data/facts.log
echo "--- $(date -Is) facts start (journal: $JOURNAL) ---" >> "$LOG"
"$NODE" src/refresh-facts.ts --journal-path "$JOURNAL" --facts-path "$FACTS" \
  --requests-per-minute "${RPC_RPM:-20}" --gt-requests-per-minute "${GT_RPM:-20}" \
  --max-mints "${FACTS_MAX_MINTS:-400}" >> "$LOG" 2>&1
ex=$?
echo "--- done exit=$ex ---" >> "$LOG"
exit $ex
