#!/usr/bin/env bash
# Live micro-pilot trader launcher (REAL FUNDS — burner wallet only).
# Requires explicit LIVE_CONFIRM=1 in ~/.config/memecoin-bot/live.env or env
# so the unit cannot accidentally broadcast without deliberate opt-in.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
CFG_DIR="$HOME/.config/memecoin-bot"

set -a
[ -f "$CFG_DIR/helius.env" ] && source "$CFG_DIR/helius.env"
[ -f "$CFG_DIR/telegram.env" ] && source "$CFG_DIR/telegram.env"
[ -f "$CFG_DIR/jupiter.env" ] && source "$CFG_DIR/jupiter.env"
[ -f "$CFG_DIR/live.env" ] && source "$CFG_DIR/live.env"
set +a

if [ "${LIVE_CONFIRM:-0}" != "1" ]; then
  echo "LIVE: refusing to start without LIVE_CONFIRM=1 in $CFG_DIR/live.env" >&2
  exit 2
fi

cd "$REPO"
mkdir -p data
exec "$NODE" --dns-result-order=ipv4first --no-network-family-autoselection \
  src/live-trader.ts \
  --confirm-live \
  --position-usd "${LIVE_POSITION_USD:-3}" \
  --min-liquidity-usd "${LIVE_MIN_LIQUIDITY_USD:-20000}" \
  --min-sells-m5 "${LIVE_MIN_SELLS_M5:-0}" \
  --max-concurrent "${LIVE_MAX_CONCURRENT:-3}" \
  --max-daily-loss-usd "${LIVE_MAX_DAILY_LOSS_USD:-10}" \
  --max-cumulative-loss-usd "${LIVE_MAX_CUMULATIVE_LOSS_USD:-15}" \
  --poll-seconds "${LIVE_POLL_SECONDS:-4}" \
  >> data/live.log 2>&1
