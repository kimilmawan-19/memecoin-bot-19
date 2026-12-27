#!/usr/bin/env bash
# Real-time shadow quote trader + Telegram notifier (read-only; zero signing).
# Reads optional ~/.config/memecoin-bot/{telegram.env,jupiter.env} and the
# public address (never private key) from burner-wallet.json if present.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
CFG_DIR="$HOME/.config/memecoin-bot"

set -a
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
  --min-liquidity-usd "${SHADOW_MIN_LIQUIDITY_USD:-20000}" \
  --min-sells-m5 "${SHADOW_MIN_SELLS_M5:-0}" \
  --max-concurrent "${SHADOW_MAX_CONCURRENT:-3}" \
  --poll-seconds "${SHADOW_POLL_SECONDS:-4}" \
  >> data/shadow.log 2>&1
