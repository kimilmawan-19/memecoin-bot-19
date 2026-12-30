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
  --min-liquidity-usd "${LIVE_MIN_LIQUIDITY_USD:-25000}" \
  --max-liquidity-usd "${LIVE_MAX_LIQUIDITY_USD:-100000}" \
  --min-sells-m5 "${LIVE_MIN_SELLS_M5:-10}" \
  --min-sellers-m5 "${LIVE_MIN_SELLERS_M5:-5}" \
  --max-buy-sell-ratio "${LIVE_MAX_BUY_SELL_RATIO:-3}" \
  --ratchet-activate-pct "${LIVE_RATCHET_ACTIVATE_PCT:-25}" \
  --ratchet-floor-pct "${LIVE_RATCHET_FLOOR_PCT:--5}" \
  --partial-exit-pct "${LIVE_PARTIAL_EXIT_PCT:-50}" \
  --runner-floor-pct "${LIVE_RUNNER_FLOOR_PCT:-5}" \
  --runner-trail-activate-pct "${LIVE_RUNNER_TRAIL_ACTIVATE_PCT:-60}" \
  --runner-trail-drop-pct "${LIVE_RUNNER_TRAIL_DROP_PCT:-20}" \
  --runner-tp2-pct "${LIVE_RUNNER_TP2_PCT:-150}" \
  --stagnation-minutes "${LIVE_STAGNATION_MINUTES:-30}" \
  --max-concurrent "${LIVE_MAX_CONCURRENT:-3}" \
  --max-daily-loss-usd "${LIVE_MAX_DAILY_LOSS_USD:-10}" \
  --max-cumulative-loss-usd "${LIVE_MAX_CUMULATIVE_LOSS_USD:-15}" \
  --poll-seconds "${LIVE_POLL_SECONDS:-4}" \
  >> data/live.log 2>&1
