#!/usr/bin/env bash
# Real-time shadow quote trader + Telegram notifier (read-only; zero signing).
# Reads optional ~/.config/memecoin-bot/{telegram.env,jupiter.env} and the
# public address (never private key) from burner-wallet.json if present.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
CFG_DIR="$HOME/.config/memecoin-bot"

set -a
[ -f "$CFG_DIR/helius.env" ] && source "$CFG_DIR/helius.env"
[ -f "$CFG_DIR/telegram.env" ] && source "$CFG_DIR/telegram.env"
[ -f "$CFG_DIR/jupiter.env" ] && source "$CFG_DIR/jupiter.env"
set +a

if [ -z "${BURNER_PUBLIC_KEY:-}" ] && [ -f "$CFG_DIR/burner-wallet.json" ]; then
  BURNER_PUBLIC_KEY=$("$NODE" -e '
    try {
      const w = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      if (typeof w.publicKey === "string") process.stdout.write(w.publicKey);
    } catch {}
  ' "$CFG_DIR/burner-wallet.json")
  export BURNER_PUBLIC_KEY
fi

cd "$REPO"
mkdir -p data
exec "$NODE" --dns-result-order=ipv4first --no-network-family-autoselection \
  src/shadow-trader.ts \
  --position-usd "${SHADOW_POSITION_USD:-3}" \
  --min-liquidity-usd "${SHADOW_MIN_LIQUIDITY_USD:-25000}" \
  --max-liquidity-usd "${SHADOW_MAX_LIQUIDITY_USD:-100000}" \
  --min-sells-m5 "${SHADOW_MIN_SELLS_M5:-10}" \
  --min-sellers-m5 "${SHADOW_MIN_SELLERS_M5:-5}" \
  --max-buy-sell-ratio "${SHADOW_MAX_BUY_SELL_RATIO:-3}" \
  --ratchet-activate-pct "${SHADOW_RATCHET_ACTIVATE_PCT:-25}" \
  --ratchet-floor-pct "${SHADOW_RATCHET_FLOOR_PCT:--5}" \
  --partial-exit-pct "${SHADOW_PARTIAL_EXIT_PCT:-50}" \
  --runner-floor-pct "${SHADOW_RUNNER_FLOOR_PCT:-5}" \
  --runner-trail-activate-pct "${SHADOW_RUNNER_TRAIL_ACTIVATE_PCT:-60}" \
  --runner-trail-drop-pct "${SHADOW_RUNNER_TRAIL_DROP_PCT:-20}" \
  --runner-tp2-pct "${SHADOW_RUNNER_TP2_PCT:-150}" \
  --stagnation-minutes "${SHADOW_STAGNATION_MINUTES:-30}" \
  --max-concurrent "${SHADOW_MAX_CONCURRENT:-3}" \
  --poll-seconds "${SHADOW_POLL_SECONDS:-4}" \
  >> data/shadow.log 2>&1
