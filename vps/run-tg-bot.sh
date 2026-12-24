#!/usr/bin/env bash
# Standalone read-only Telegram interactive dashboard bot.
# Single getUpdates poller so shadow & live traders never hit 409 Conflict.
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
  src/telegram-bot.ts \
  >> data/tg-bot.log 2>&1
