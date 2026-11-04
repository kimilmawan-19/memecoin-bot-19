# VPS runtime (Linux port of the Windows layer)

Batas kerja yang TIDAK boleh dilanggar (aturan user, 3 Nov 2026): folder ini dan
unit systemd `memecoin-*` saja yang boleh disentuh di VPS. **Jangan pernah**
menyentuh `/home/ubuntu/meridian*`, `~/.pm2` (app user dikelola PM2), node sistem
v20, sshd, atau file apa pun di luar `memecoin-bot*`, `runtime/node24`,
`~/.config/systemd/user/memecoin-*`, `~/.config/memecoin-bot/`,
`~/memecoin-bot-backups`.

## Pemetaan Windows -> Linux
| Windows | Linux |
|---|---|
| Task Scheduler watchdog 15 menit + loop ps1 | `memecoin-bot.service` (Restart=always, RestartSec=60) + `vps/run-loop.sh` |
| ensure-stream-loop marker gate | `run-loop.sh` internal wait-loop (semantics sama: credit-cap/max-restarts auto-expire UTC, lainnya butuh manusia) |
| run-harvest.ps1 (07:15) | `memecoin-harvest.{service,timer}` + `vps/run-harvest.sh` (deadline 150m bawaan) |
| run-refresh-facts.ps1 (07:45) | `memecoin-facts.{service,timer}` + `vps/run-facts.sh` (max 400 mint, urgent-first) |
| backup-data.ps1 (07:05) | `memecoin-backup.{service,timer}` + `vps/backup-data.sh` (staging, journal cut-at-newline, gate integritas, retensi 14) |
| DPAPI cache API key | `~/.config/memecoin-bot/helius.env` (mode 600, diisi USER sendiri; nilai tidak pernah lewat log/script) |
| OneDrive fallback-log | tidak diperlukan di ext4 |

## Arsitektur final (keputusan user 3 Nov)
VPS = SATU-SATUNYA runtime (koleksi 24/7). Laptop = **hanya penghubung + developer**:
4 task koleksi tetap DISABLED permanen (tetap ter-register sebagai rollback darurat;
jangan di-enable selama VPS hidup), diganti satu task laptop baru:
`MemecoinBot VPS Pull` (scripts/install-vps-pull.ps1, 08:15 WIB) yang menarik
`~/memecoin-bot-backups/latest-data.tar.gz` (dibuat backup-data.sh tiap 07:05) ke
`%USERPROFILE%\memecoin-bot-vps-backups\latest\` untuk replay/analisis lokal.
CATATAN: MyDocuments di laptop dev ter-redirect ke OneDrive KORPORAT, jadi default
pull sengaja memakai folder lokal $env:USERPROFILE (bukan Documents).
Untuk replay memakai mirror: arahkan --journal-path/--candles-dir/--facts-path
ke folder latest\ tersebut (data laptop per cut-over tetap ada utuh di repo data\).

## Operasi
```bash
export XDG_RUNTIME_DIR=/run/user/$(id -u)
systemctl --user status|start|stop memecoin-bot.service
journalctl --user -u memecoin-bot.service -f            # supervisor console
less ~/memecoin-bot/data/stream-loop/stream-loop-<utc>-iter<N>.log   # per-iterasi
systemctl --user list-timers | grep memecoin
systemctl --user start memecoin-harvest.service          # manual run (Priority recent:)
HARVEST_PRIORITY=recent ~/memecoin-bot/vps/run-harvest.sh  # override via env
```
Timer `Persistent=true` = padanan StartWhenAvailable (catch-up setelah downtime).

## Checklist recovery VPS (jalankan berurutan saat port 22 hidup lagi)
1. Health: `systemctl --user is-active memecoin-bot` — harus active; journal
   `data/discovered-events.jsonl` tumbuh; checkpoint fresh; ledger hari roll
   otomatis; accept-gap mencatat downtime (fail-closed, tidak perlu intervensi)
2. Deploy `545b55a`+: push dari Documents ke remote `vps`, `git pull` di
   `~/memecoin-bot`, lalu `bash -n vps/backup-data.sh && chmod 755 vps/*.sh`
3. Laptop: `scripts/install-vps-pull.ps1` (register task pull 08:15) + jalankan
   `scripts/pull-vps-data.ps1` manual sekali — mirror pertama ke
   `Documents\memecoin-bot-vps-backups\latest\`
4. Catat tanggal resume di `docs/rule-freeze.md` §G1 (window forward dimulai dari
   kohort H+1 setelah resume), laporkan status.

## Cut-over rule (satu runtime!)Laptop TIDAK BOLEH menjalankan stream/harvest/facts bersamaan dengan VPS —
dua-duanya menulis checkpoint/cursor sendiri dan akan bercabang (journal & kredit
dobel). Prosedur: matikan 4 task scheduler laptop (uninstall-scheduler atau
Disable-ScheduledTask) -> copy data final -> install.sh -> start bot -> pantau.
Rollback: matikan unit VPS, nyalakan kembali task laptop (checkpoint terakhir ada
di kedua mesin lewat rsync).
