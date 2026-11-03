#!/usr/bin/env bash
# Install the user-level systemd units on the VPS (deploy user = ubuntu).
# Boundaries: only touches ~/.config/systemd/user/memecoin-*, the repo itself,
# ~/.config/memecoin-bot/ and ~/memecoin-bot-backups. NEVER meridian*, .pm2,
# system node or system sshd.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="$HOME/.config/systemd/user"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"

if [ ! -d "$XDG_RUNTIME_DIR" ]; then
  echo "no user manager yet (/run/user/$(id -u)); enabling linger via sudo..."
  sudo loginctl enable-linger "$(id -un)"
  sleep 2
fi
[ -d "$XDG_RUNTIME_DIR" ] || { echo "XDG_RUNTIME_DIR still missing - abort"; exit 1; }
# linger ALWAYS on, even when a session already created /run/user: without it
# the user manager (and every memecoin unit) dies when the last SSH session
# closes, and does not come back after reboot. Nov 3 cut-over caught exactly
# this because the first enable-linger line never executed (PS parse abort).
sudo loginctl enable-linger "$(id -un)"
echo "linger now: $(loginctl show-user "$(id -un)" | grep -i '^Linger')"

mkdir -p "$UNIT_DIR" "$HOME/.config/memecoin-bot"
if [ ! -f "$HOME/.config/memecoin-bot/helius.env" ]; then
  echo "NOTE: ~/.config/memecoin-bot/helius.env missing (etape 8 = user places the"
  echo "      API key himself). Bot unit will be enabled but stay down until then."
fi

cp "$REPO/vps/systemd"/memecoin-*.service "$REPO/vps/systemd"/memecoin-*.timer "$UNIT_DIR/"
chmod 755 "$REPO"/vps/*.sh
systemctl --user daemon-reload
systemctl --user enable --now memecoin-harvest.timer memecoin-facts.timer memecoin-backup.timer
systemctl --user enable memecoin-bot.service
[ -f "$HOME/.config/memecoin-bot/helius.env" ] && systemctl --user start memecoin-bot.service

echo '=== timers ==='
systemctl --user list-timers --all | grep -E 'memecoin|NEXT' || true
echo '=== bot state ==='
systemctl --user --no-pager status memecoin-bot.service | head -5
