#!/usr/bin/env bash
# One-command operator dashboard for VPS discovery stream, burner wallet, and shadow trader.
set -euo pipefail
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
CFG_DIR="$HOME/.config/memecoin-bot"

echo "=== SERVICES ==="
for svc in memecoin-bot.service memecoin-shadow.service memecoin-live.service memecoin-tg-bot.service; do
  st=$(systemctl --user is-active "$svc" 2>/dev/null || true)
  echo "  $svc: ${st:-not-installed}"
done
if [ -f "$REPO/data/pause-entries.flag" ]; then
  echo "  entryPause: PAUSED"
else
  echo "  entryPause: active"
fi
if [ -s "$CFG_DIR/jupiter.env" ] && grep -q '^JUPITER_API_KEY=.' "$CFG_DIR/jupiter.env" 2>/dev/null; then
  echo "  jupiterKeyConfigured: true"
else
  echo "  jupiterKeyConfigured: false"
fi

echo "=== BURNER WALLET (PUBLIC VIEW ONLY) ==="
if [ -f "$CFG_DIR/burner-wallet.json" ]; then
  "$NODE" "$REPO/src/burner-wallet.ts" status --wallet-path "$CFG_DIR/burner-wallet.json"
else
  echo "  not initialized yet (run: $NODE src/burner-wallet.ts init)"
fi

echo "=== DISCOVERY CHECKPOINT ==="
if [ -f "$REPO/data/helius-discovery-cursors-stream.json" ]; then
  "$NODE" -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const ageSec = Math.round((Date.now() - Date.parse(c.updatedAt)) / 1000);
    console.log({ committedSlot: c.committedSlot, updatedAt: c.updatedAt, ageSec });
  ' "$REPO/data/helius-discovery-cursors-stream.json"
else
  echo "  missing"
fi

echo "=== SHADOW TRADER STATE ==="
if [ -f "$REPO/data/shadow-state.json" ]; then
  "$NODE" -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const wr = s.stats.tradesTotal > 0 ? +((s.stats.winsTotal / s.stats.tradesTotal) * 100).toFixed(1) : 0;
    console.log({
      updatedAt: s.updatedAt,
      openPositions: s.openPositions.map((p) => ({
        mint: p.mint,
        entryUsd: +p.entryUsd.toFixed(2),
        lastReturnPct: +p.lastReturnPct.toFixed(2),
        holdMin: +((Date.now() - p.openedAtMs) / 60000).toFixed(1)
      })),
      pendingPlus60s: s.pending.length,
      tradesTotal: s.stats.tradesTotal,
      winPct: wr,
      dailyPnlUsd: +s.stats.dailyPnlUsd.toFixed(2),
      cumulativePnlUsd: +s.stats.cumulativePnlUsd.toFixed(2),
      killSwitch: s.killSwitch.active ? s.killSwitch.reason : "off",
      skippedTotal: s.stats.skippedTotal,
      skipReasons: s.stats.skipReasons
    });
  ' "$REPO/data/shadow-state.json"
else
  echo "  shadow-state.json not created yet"
fi

echo "=== LIVE TRADER STATE ==="
if [ -f "$REPO/data/live-state.json" ]; then
  "$NODE" -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const wr = s.stats.tradesTotal > 0 ? +((s.stats.winsTotal / s.stats.tradesTotal) * 100).toFixed(1) : 0;
    console.log({
      updatedAt: s.updatedAt,
      openPositions: s.openPositions.length,
      pendingPlus60s: s.pending.length,
      unresolvedOrder: s.unresolvedOrder,
      tradesTotal: s.stats.tradesTotal,
      winPct: wr,
      dailyPnlUsd: +s.stats.dailyPnlUsd.toFixed(2),
      cumulativePnlUsd: +s.stats.cumulativePnlUsd.toFixed(2),
      executionFailures: s.stats.executionFailures,
      killSwitch: s.killSwitch.active ? s.killSwitch.reason : "off"
    });
  ' "$REPO/data/live-state.json"
else
  echo "  not started yet (micro-pilot standby)"
fi
