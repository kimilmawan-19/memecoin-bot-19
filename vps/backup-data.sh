#!/usr/bin/env bash
# Port of scripts/backup-data.ps1: staging snapshot, journal cut at the last
# newline (append-safe), node-verified integrity gate, atomic move, 'latest'
# symlink (POSIX analog of the Windows junction), retention prune.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${MEMECOIN_NODE:-$HOME/runtime/node24/bin/node}"
DATA="$REPO/data"
ROOT="${BACKUP_ROOT:-$HOME/memecoin-bot-backups}"
KEEP="${KEEP:-14}"
[ -d "$DATA" ] || { echo "no data directory to back up: $DATA"; exit 2; }
mkdir -p "$ROOT"

FILES=(discovered-events.jsonl helius-credit-ledger.json
  helius-discovery-cursors.json helius-discovery-cursors-stream.json
  mint-facts.jsonl shadow-state.json shadow-trades.jsonl
  live-state.json live-trades.jsonl)
DIRS=(candles)

stamp=$(date -u +%Y%m%d-%H%M%S)
staging="$ROOT/.incomplete-$stamp"
final="$ROOT/snapshot-$stamp"
rm -rf "$staging"; mkdir -p "$staging"
trap 'rm -rf "$staging"' EXIT

for f in "${FILES[@]}"; do [ -f "$DATA/$f" ] && cp "$DATA/$f" "$staging/$f"; done
for d in "${DIRS[@]}"; do [ -d "$DATA/$d" ] && cp -a "$DATA/$d" "$staging/$d"; done

# Journal: cut at the last newline so a torn trailing line can never enter
# a snapshot (the live journal is being appended while we read).
"$NODE" -e '
const fs = require("fs");
const p = process.argv[1];
if (fs.existsSync(p)) {
  let s = fs.readFileSync(p, "utf8");
  const c = s.lastIndexOf("\n");
  fs.writeFileSync(p, c >= 0 ? s.slice(0, c + 1) : "", "utf8");
}' "$staging/discovered-events.jsonl"

# Integrity gate: every non-empty line must parse and carry schema v1.
"$NODE" -e '
const fs = require("fs");
const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.trim());
for (const l of lines) {
  const o = JSON.parse(l);
  if (o.v !== 1) throw new Error("unexpected journal schema version in snapshot");
}
console.log("journal verified: " + lines.length + " line(s)");' "$staging/discovered-events.jsonl"

trap - EXIT
[ -e "$final" ] && rm -rf "$final"
mv "$staging" "$final"
ln -sfn "$final" "$ROOT/latest"
echo "snapshot ready: $final"
echo "latest -> $final"

count=0
for s in $(ls -d "$ROOT"/snapshot-* 2>/dev/null | sort -r); do
  count=$((count + 1))
  if [ "$count" -gt "$KEEP" ]; then rm -rf "$s"; echo "pruned: $s"; fi
done

# Etape-9 pull support: the snapshot we JUST made is a complete mirror
# (journal cut-at-newline, checkpoint, ledger, sidecar, candles) — ship it
# as ONE tarball so the laptop control box can scp one file per day.
tar -czf "$ROOT/latest-data.tar.gz" -C "$final" .
echo "live bundle: $ROOT/latest-data.tar.gz ($(du -h "$ROOT/latest-data.tar.gz" | cut -f1))"
