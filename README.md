# Memecoin Bot 19

Fondasi bot Solana yang **belum bisa melakukan trading**. Versi ini menjalankan satu siklus observasi dari berkas contoh, memvalidasi data, menerapkan gerbang risiko deterministik, dan mencatat keputusan `SKIP`. CLI default tidak membuka koneksi jaringan atau LLM. Repo memiliki transport RPC baca-saja dan LLM opsional yang hanya aktif bila dibuat eksplisit; belum ada wallet, signer, SDK trading, atau transaksi. Sejak Phase 4, discovery berjalan **kontinu dan otonom** (stream → verifikasi → jurnal → cache candle → backtest offline) di bawah Windows Task Scheduler tanpa hak administrator; kondisi seluruh rantai dirangkum satu perintah `./scripts/status.ps1`. Eksekusi tetap tidak ada dan tetap memerlukan desain serta peninjauan terpisah.

## Menjalankan

Perlu Node.js 24 atau lebih baru. Siklus dan tes runtime tidak memerlukan instalasi paket. Pemeriksaan tipe memerlukan dependensi pengembangan yang dipin di `pnpm-lock.yaml`; instal dengan `pnpm install --frozen-lockfile --ignore-scripts` lalu jalankan `pnpm typecheck`.

```sh
node src/cli.ts
node --test tests/*.test.ts
```

Masukan bawaan adalah `fixtures/candidates.json`. Berkas lain dapat dipakai dengan `node src/cli.ts path/to/candidates.json`. Keluaran ringkas muncul di terminal; rekaman keputusan terstruktur ditambahkan ke `data/decisions.jsonl` (diabaikan Git). Berkas masukan dibatasi 256 KiB dan 100 kandidat. Nilai di luar format yang ditentukan ditolak.

Status `PASS` pada gerbang risiko hanya berarti data contoh memenuhi pemeriksaan awal. Data contoh tidak membuktikan kondisi on-chain. Semua kandidat tetap `SKIP` karena strategi, data langsung, dan otorisasi eksekusi belum tersedia. Jangan masukkan private key atau kredensial ke berkas masukan.

## Phase 1

`src/core/` berisi model, satuan, skema proposal agen, dan aturan transisi status. `src/application/ports.ts` mendefinisikan antarmuka baca-saja dan jurnal keputusan. Mode runtime hanya `fixture`; `BOT_MODE=live` ditolak. Tes batas impor memastikan core, application, dan screener tidak mengimpor SDK, signer, jaringan, atau eksekusi. Proposal `BUY` pada tes kontrak tetap data tidak tepercaya dan tidak dapat dikirim sebagai transaksi.

Rancangan lengkap dan batas keamanan ada di [audit arsitektur](docs/architecture-audit.md). Langkah selanjutnya adalah menambahkan adapter data baca saja beserta verifikasi sumber, lalu replay/paper mode. Eksekusi live memerlukan desain dan peninjauan terpisah.

GMGN Agent API Free dipilih sebagai **provider intelijen tambahan**, bukan syarat bot berjalan. Adapter GMGN belum aktif; gunakan API key dengan izin baca saja saat implementasi nanti. Batas Free berbobot per endpoint, sehingga adapter perlu kuota bersama, cache, cooldown dan fallback. Rinciannya ada di bagian 8 audit arsitektur.

## Phase 2

`src/providers/fixture.ts` memuat observasi contoh dengan batas ukuran dan skema ketat. `src/intelligence/normalize.ts` menyatukan fakta ke `TokenIntelligence`, menyimpan asal dan waktu data, menandai nilai yang bertentangan, dan menghitung ID snapshot dari isinya. Fakta kedaluwarsa, kategori tanpa nilai, atau nilai bertentangan tidak dapat meloloskan gerbang evaluasi. `src/intelligence/collect.ts` memberi batas waktu per provider dan mengabaikan respons rusak tanpa mencatat isi respons atau pesan kesalahannya. Contoh data ada di `fixtures/observations.json`; tes kontraknya di `tests/providers.test.ts`.

`src/providers/gmgn/quota.ts` hanya berisi simulasi pengatur kuota berbobot, jeda antarpermintaan, cache menurut rute/token/versi skema, deduplikasi, dan cooldown untuk tes. Belum ada URL, klien HTTP, API key, atau adapter GMGN aktif. `InMemoryWeightedQuota` hanya berlaku dalam satu proses. Sebelum mengaktifkan GMGN, periksa endpoint, bobot dan izin akun yang berlaku, lalu ganti penyimpanan kuota dengan ledger atomik yang digunakan bersama semua proses pemakai key. Respons GMGN tetap perlu adapter skema khusus dan tes kontrak. CLI tetap menggunakan fixture Phase 1 dan hanya menghasilkan `SKIP`.

## Phase 3

`src/application/trading-adapter.ts` mendefinisikan kontrak trading **khusus dry-run**. `src/execution/fnzero/dry-run.ts` memetakan intent ke bentuk pratinjau FnZero dan memeriksa quote serta saldo dari fixture lokal. `buy`/`sell` hanya mengembalikan `SIMULATED` tanpa signature; CLI tetap fixture-only. Tidak ada SDK FnZero, wallet, signer, RPC, atau transaksi yang dijalankan. Detail batasan dan keputusan yang masih terbuka ada di [catatan Phase 3](docs/phase-3-dry-run.md).

## Phase 4

`src/discovery/` mengenali event token baru Pump, migrasi PumpSwap, dan pool Raydium CPMM dari transaksi Solana yang sudah `finalized`. `src/providers/solana/discovery-rpc.ts` menyediakan dua metode RPC baca-saja. Polling eksplisit tetap tersedia sebagai jalur legacy dengan checkpoint lokal dan pagination/backfill bertahap. Untuk discovery kontinu, gunakan Helius Parsed Streams sebagai petunjuk berfilter dan verifikasi setiap signature dengan `getTransaction` finalized; gap dan backfill memakai `getTransactionsForAddress` mode `full`. CLI siklus utama belum memakai discovery jaringan dan tetap `SKIP`. Rincian aliran, sumber IDL, batasan, dan perintah baru ada di [catatan Phase 4](docs/phase-4-discovery.md).

## Phase 5

`src/intelligence/feature-frame.ts` memvalidasi frame trade, wallet, holder, dan cadangan quote untuk satu pool dengan dua window yang selaras. `src/intelligence/features.ts` menghitung metrik deskriptif yang tersedia dan meninggalkan skor organik, probabilitas wash trading, serta price impact sebagai `null`. Provider `src/providers/feature-fixture.ts` hanya membaca `fixtures/features.json` yang sintetis; tidak ada API atau trading aktif. Bukti vault dalam fixture diperiksa konsistensi strukturnya, tetapi belum diverifikasi terhadap jaringan. Detail metode, batas keamanan, dan tes ada di [catatan Phase 5](docs/phase-5-intelligence.md). CLI tetap `SKIP`.

## Phase 6

`src/risk/` memuat kebijakan deterministik untuk fakta token, batas portofolio dan guard simulasi. `src/application/simulate.ts` hanya mengizinkan pratinjau BUY melalui adapter dry-run setelah semua gerbang lolos. Data dan ambang dalam tes bersifat sintetis; manifest program belum memvalidasi transaksi final. Tidak ada otorisasi live, signer, atau pengiriman transaksi. CLI tetap `SKIP`. Detail batasan dan pengujian ada di [catatan Phase 6](docs/phase-6-risk-engine.md).

## Phase 7

`src/agents/screener/` menyiapkan prompt data terbatas dan mengubah jawaban LLM menjadi proposal `BUY/SKIP` yang tervalidasi. `src/llm/` menyediakan provider OpenAI/OpenRouter yang hanya aktif bila dibuat secara eksplisit oleh pemanggil tepercaya; tes menggunakan transport palsu tanpa API key nyata. `src/screening/fixture-risk.ts` menghubungkan gerbang Phase 6 sebelum Screener dalam tes. Timeout, respons rusak, atau bukti tidak cocok menjadi `SKIP`. CLI tetap fixture-only dan `SKIP`; proposal LLM tidak mempunyai akses trading. Detailnya ada di [catatan Phase 7](docs/phase-7-screener.md).

## Patch audit Phase 1–7

Enam temuan audit telah dipatch pada alur simulasi. Lihat [catatan patch](docs/phase-1-7-patch.md) untuk kontrak data yang berubah dan batas reservation satu proses. `node --test tests/pipeline.test.ts` menguji sambungan discovery fixture, fitur, normalisasi, risk gate, mock LLM, jurnal, dan preview tanpa jaringan. CLI tetap menjalankan contoh `SKIP`; tes integrasi ini bukan mode live atau paper trading penuh.

## Phase 8

`src/positions/` memantau pemicu exit deterministik dan memvalidasi bukti fill sintetis. `src/agents/manager/` hanya menghasilkan proposal `HOLD/REDUCE/EXIT`; hard exit melewati LLM. Guard SELL di `src/risk/sell-guard.ts` memeriksa posisi, jumlah, quote, saldo, dan intent sebelum preview dry-run. Preview tidak mengubah posisi atau menjadi transaksi; hasil tanpa rute tetap belum terselesaikan. Lihat [catatan Phase 8](docs/phase-8-manager.md). CLI tetap `SKIP` tanpa wallet atau transaksi.

## Pemeriksaan lokal Helius baca-saja

`pnpm helius:readonly` memeriksa identitas Mainnet, slot finalized, lalu memindai paling banyak lima signature finalized terbaru untuk Pump dan Raydium CPMM. Event yang berhasil diparse melewati risk gate lokal dengan fakta risiko `UNKNOWN`, sehingga hasilnya tetap `SKIP`. Perintah ini tidak menyimpan ledger, menandatangani, atau mengirim transaksi; ini pemeriksaan satu kali, bukan polling kontinu. Di Windows, jalankan `./scripts/run-helius-readonly.ps1` dari root repo; kunci tersimpan akan dipakai otomatis, atau diminta lewat prompt tersembunyi jika belum disimpan.

Jalur discovery kontinu yang disarankan memakai Helius Parsed Streams. Pertama, tutup riwayat lama dengan backfill borongan:

```sh
pnpm helius:reconcile --dry-run
pnpm helius:reconcile
```

`helius:reconcile` membaca checkpoint lama, menghitung rentang slot, menampilkan estimasi halaman/kredit pada `--dry-run`, lalu memakai `getTransactionsForAddress` mode `full` dengan filter slot finalized. Perintah ini menolak rentang yang melewati `--max-slots` atau `--max-credits`, dan hanya menulis checkpoint v3 setelah seluruh halaman berhasil diparse. Checkpoint v2 tidak diubah jika reconcile gagal. Di Windows gunakan `./scripts/run-helius-reconcile.ps1` (tambahkan `-DryRun` untuk pratinjau). Jika kode dijalankan dari worktree sementara, arahkan checkpoint ke file repo utama dengan `--state-path "D:\path\ke\repo\data\helius-discovery-cursors.json"` atau `-StatePath` pada skrip PowerShell.

Setelah reconcile selesai, jalankan:

```sh
pnpm helius:stream
```

Stream berlangganan ke Pump `create`/`create_v2`/migrasi dan Raydium CPMM `initialize`/`initialize_with_permission` melalui Parsed Streams. Untuk fase awal berbudget Free, gunakan `--scope graduated` (hanya migrasi Pump + pool Raydium CPMM; backlog create lama dilewati lewat `abandonedRanges` yang tercatat di checkpoint) dan `--daily-credit-cap` sebagai plafon harian lokal (`data/helius-credit-ledger.json`); saat plafon terlampaui stream berhenti tertutup dengan `Discovery credit cap reached`. `--max-runtime-minutes` menghentikan stream secara bersih untuk smoke test. Gap besar juga bisa ditutup tanpa scan memakai `pnpm helius:reconcile --accept-gap` (head dinaikkan, rentang dicatat sebagai `operator-accepted`; checkpoint v3 wajib ada). Setiap notifikasi hanya dianggap petunjuk: signature diverifikasi ulang dengan `getTransaction` finalized dan `parseDiscoveryTransaction` (discriminator + posisi akun). Stream hanya menerima commitment `confirmed`, jadi notifikasi tidak pernah menjadi bukti. Jika koneksi putus, stream merekonsiliasi rentang slot yang terlewat; bila gap melebihi `--max-gap-slots` atau `--max-gap-credits`, proses berhenti dengan `GAP_BLOCKED` dan checkpoint tidak maju. Di Windows gunakan `./scripts/run-helius-stream.ps1`. Biaya yang perlu diperhitungkan: Parsed Streams 1 kredit per event, `getTransaction` 1 kredit per signature, dan `getTransactionsForAddress` 10 kredit per 100 transaksi full (minimum 10).

Secara default stream menjalankan audit setiap 3 jam (ps1 `-AuditIntervalMinutes`, default 180; watchdog meneruskan 180): 100 slot terakhir di belakang penanda air sesi (watermark) dengan lag 32 slot dibandingkan dengan scan `getTransactionsForAddress`. Jika scan penuh menemukan event yang tidak pernah diterima stream, atau stream melihat event yang tidak ada di scan penuh, proses berhenti tertutup dengan `Parsed Streams audit mismatch; review required`. Audit dibatasi `--audit-max-credits` (default 5.000). Parameter dapat diubah dengan `--audit-interval-minutes`, `--audit-slots`, dan `--audit-lag-slots`. Catatan riwayat: guard lama menganjar jendela audit ke head (`committedSlot >= head - 32`), padahal di scope graduated penanda air selalu tertinggal ratusan slot dari head sehingga audit praktis tidak pernah berjalan; sejak 22 Okt jendela dianjar ke penanda air sesi dan tidak pernah menyentuh wilayah di bawah titik mulai sesi (tes regresi di `tests/stream-session.test.ts`). Audit pertama yang benar-benar tereksekusi muncul ±3 jam setelah sesi stream berikutnya mulai (restart alami).

Setiap batch event yang terverifikasi juga di-journal ke file JSONL append-only di samping checkpoint (`discovered-events.jsonl`, dapat diubah dengan `--journal-path`; diabaikan Git). Dedup per `evidenceId` bertahan lintas restart, dan kegagalan tulis membatalkan batch sebelum checkpoint maju — file ini menjadi korpus bahan bakar backtest.

API key hanya dibuka di memori, tidak masuk checkpoint, dan tidak dicetak. Signature lengkap tidak dicetak; diagnostik hanya memakai prefix delapan karakter. Perintah ini tetap read-only dan tidak pernah menandatangani atau mengirim transaksi.

Jalur polling lama tetap tersedia untuk replay/offline, tetapi tidak disarankan untuk discovery kontinu. Untuk polling bertahap yang dapat dilanjutkan setelah proses ditutup, jalankan `pnpm helius:poll` atau `scripts/run-helius-poll.ps1` di Windows. Pemanggilan pertama menyimpan head finalized sebagai checkpoint tanpa backfill; bila backlog melebihi batas, output menandai `checkpoint: backfilling` dan tiap pemanggilan memproses paling banyak 50 signature per program sebelum menyimpan posisi lanjutannya. Jalankan lagi secara berkala; ini bukan service latar belakang. Checkpoint lokal berada di `data/helius-discovery-cursors.json`, diabaikan Git, dan tidak berisi API key. Bila RPC sudah tidak dapat menemukan titik acuan lama, poller berhenti dengan aman tanpa memajukan checkpoint. Jika proses terhenti paksa, periksa bahwa tidak ada poll yang berjalan sebelum menghapus file lock `data/helius-discovery-cursors.json.lock`. Semua kandidat tetap `SKIP` selama fakta risiko belum tersedia, dan perintah ini tidak pernah menandatangani atau mengirim transaksi.

Setiap hasil poll memuat `progress` per sumber (`pumpfun`, `raydium-cpmm`): `backfilling`, `newestSlot`/`oldestSlot` dari signature yang diproses, dan `anchorSlot` sebagai titik akhir backfill. Backfill yang sehat menurunkan `oldestSlot` di setiap poll menuju `anchorSlot`; selisih keduanya adalah sisa jarak dalam slot. Jika selama backfill yang sama `newestSlot` sebuah poll lebih tinggi dari `oldestSlot` poll sebelumnya, provider tidak mengikuti `before`. Jika halaman sudah lebih tua dari `anchorSlot` tanpa memuat anchor, poll gagal dengan `Discovery backfill passed its anchor; review required` dan checkpoint tidak maju.

Di Windows, simpan kunci satu kali dengan `./scripts/save-helius-key.ps1` dari root repo. Kunci disimpan terenkripsi memakai DPAPI untuk akun Windows saat ini di `%LOCALAPPDATA%\MemecoinBot\helius-api-key.dpapi`; tidak ada kunci plaintext yang ditulis ke repo. Setelah itu skrip Helius memakainya otomatis. Untuk meminta input manual lagi, hapus cache dengan `./scripts/remove-helius-key.ps1`.

`./scripts/run-helius-backfill.ps1` adalah jalur legacy dan sekarang menampilkan peringatan deprecation. Default-nya maksimal 20 poll dengan jeda 30 detik, berhenti saat checkpoint bukan `backfilling`, dan mencoba kembali `Discovery RPC unavailable` maksimal dua kali dengan jeda 60 detik. Batas dapat diatur dengan `-MaxRuns` (1–60), `-DelaySeconds` (10–300), dan `-RpcRetries` (0–5). Untuk backfill baru gunakan `helius:reconcile`; untuk discovery kontinu gunakan `helius:stream`.

## Otonomi: loop, watchdog, scheduler (tanpa admin)

Discovery tahan-banting dirakit dari tiga lapis, semuanya user-scoped (tidak ada instalasi mesin, tidak ada `HKLM`, tidak ada Program Files):

1. **Loop supervisor** `scripts/run-helius-stream-loop.ps1` — tiap iterasi accept-gap lebih dulu (downtime dicatat di `abandonedRanges`, tidak pernah membayar backfill penuh) lalu menjalankan stream. Kematian transien (koneksi putus, rotasi server `1001` dari endpoint beta Helius) restart otomatis dengan backoff eksponensial. Loop berhenti untuk manusia (menulis **stop-marker** `data/stream-loop/loop-stop.json` berisi alasan + waktu) pada: cap kredit harian (`credit-cap`, kedaluwarsa otomatis saat hari UTC berganti ±07.00 WIB), `audit-mismatch`, `stale-lock`, `config`, `repeated-fast-failure`, `node-version`, atau `max-restarts` (auto-expire juga). Keluaran tiap iterasi ke `data/stream-loop/stream-loop-<utc>-iter<k>.log`.
2. **Tiga Scheduled Task** via `scripts/install-scheduler.ps1` (idempoten `-Force`; hapus dengan `scripts/uninstall-scheduler.ps1`; trigger logon di-scope ke user — versi "semua user" menolak tanpa admin; repetisi butuh `Duration=P9999D` eksplisit di PS 5.1):
   - **MemecoinBot Stream Watchdog** (`scripts/ensure-stream-loop.ps1`) — logon + delay 2 menit dan ulang tiap 15 menit: melaunch loop tersembunyi hanya bila tidak ada loop/stream hidup. Deteksi proses memakai bentuk argv persis (`src\helius-stream.ts`, `-File ...\run-helius-stream-loop.ps1`) dengan PID dicatat sebagai bukti; eksklusi teks probe supaya proses inspeksi/harness tidak pernah terhitung. Menghormati stop-marker. Fallback PATH node berurutan: node sistem → `%LOCALAPPDATA%\Programs\nodejs` → node runtime harness.
   - **MemecoinBot Candle Harvest** — harian 07:15 menjalankan `scripts/run-harvest.ps1`.
   - **MemecoinBot Data Backup** — harian 07:05 menjalankan `scripts/backup-data.ps1`.
3. **Pemulihan state** — lock yang tertinggal akibat power-loss di-steal otomatis oleh `withDiscoveryCursorLock` hanya bila holder terbukti mati (dibuat sebelum boot terkini, atau PID mati dengan lock berumur >2 menit); lock milik proses hidup tetap ditolak tertutup. Replay lock diuji di `tests/discovery-cursor-store.test.ts`.

Node.js ≥ 24 tidak tersedia via PATH di mesin ini dan MSI resminya menuntut admin; metode non-admin yang dipakai: **ZIP portable resmi nodejs.org** (diverifikasi SHA-256 terhadap `SHASUMS256.txt`) diekstrak ke `%LOCALAPPDATA%\Programs\nodejs` dan didaftarkan ke **PATH user** saja.

Backup men-snapshot jurnal (dipotong ke newline utuh terakhir), checkpoint, ledger, dan cache candle ke luar repo — default `MyDocuments\memecoin-bot-backups` (bila folder itu tersinkron cloud, snapshot ikut naik; isinya hanya data on-chain publik). Gate integritas: setiap baris jurnal snapshot harus tetap terparsir sebelum snapshot dianggap sah; rotasi 14 snapshot + junction `latest`. Semua tulis atomik staging-then-move.

Satu perintah kesehatan seluruh rantai: `./scripts/status.ps1` — read-only, menampilkan proses + node mana yang dipakai, marker, jadwal task, status stream terbaru, checkpoint + umur, jurnal, ledger, statistik cache candle, dan backup; `evidenceId`/signature lengkap tidak pernah dicetak.

## Backtest offline (korpus → strategi)

Seluruh jalur backtest **nol request jaringan**: membaca jurnal `discovered-events.jsonl` dan cache candle lokal.

- **Loader kandidat** (`src/backtest/candles.ts`): hanya event ber-pool DEX yang bisa di-replay; pricing pra-kelulusan (bonding curve) di luar cakupan MVP — lihat [riset sumber data](docs/backtest-data-sources.md).
- **Harvester** (`src/harvest-candles.ts`, `src/backtest/gecko.ts`): GET publik `api.geckoterminal.com` saja, pacing default 25 req/menit (maks 30), backoff 429/5xx, 404 → `missing`. Bentuk respons terverifikasi empiris 21 Okt 2026 (`attributes.ohlcv_list` numerik; `limit=1000`; docs lama `ohlcv` string juga diterima). **Kebijakan dua-pass**: fetch pertama setelah pool berumur `--min-pool-age-hours` (24), refresh ≤ sekali per `--refresh-hours` (24) selama jendela `--window-days` (7) terbuka, pass final setelah jendela tertutup; pool `missing`/`exhausted` (sejarah provider mulai setelah event — jendela takkan pernah tercover) tidak diminta lagi. `--dry-run` menampilkan rencana tanpa request.
- **Cache** (`src/backtest/candle-store.ts`): `data/candles/<pool>/`, merge append-only per timestamp, tulis atomik tmp+rename, meta per pool; provider fail-tertutup — cache korup berarti `NO_DATA`, bukan seri parsial.
- **Replay** (`src/backtest/replay.ts`): entry pada candle pertama setelah delay + slippage; exit `STOP`/`TARGET`/`MAX_HOLD` dengan stop didahulukan dalam satu candle (konservatif); fee dua arah; `NO_DATA` eksplisit; timestamp candle dan exit tercatat (`entryTimeMs`/`exitTimeMs`).
- **Analitik & policy grid** (`src/backtest/analytics.ts`): kurva ekuitas realized-only + max drawdown, profit factor (null bila tanpa loss — bukan Infinity), expectancy USD, split `resolvedTrades` vs `earlyExitTrades` (kontaminasi `DATA_END` pada korpus muda terlihat, tidak tersembunyi), dan `runPolicyGrid` 8 policy baku (variasi stop × target × max-hold) dengan memoisasi — satu pembacaan store per (pool, window) untuk seluruh grid.

Perintah (dari root repo utama; node sistem dipakai, tanpa DPAPI karena murni offline):

```powershell
node src/harvest-candles.ts --journal-path data\discovered-events.jsonl --candles-dir data\candles --dry-run   # rencana
node src/harvest-candles.ts --journal-path data\discovered-events.jsonl --candles-dir data\candles              # harvest nyata (publik)
node src/run-backtest.ts    --journal-path data\discovered-events.jsonl --candles-dir data\candles --grid      # bandingkan 8 exit policy
node src/model-eval.ts      --journal-path data\discovered-events.jsonl --candles-dir data\candles --horizon h24  # evaluasi baseline label-based
node src/model-eval.ts      --journal-path data\discovered-events.jsonl --candles-dir data\candles --horizon h24 --facts-path data\mint-facts.jsonl  # sama, + join sidecar P4′ (otoritas & likuiditas nyata ke features)
node src/paper-replay.ts      --journal-path data\discovered-events.jsonl --candles-dir data\candles --facts-path data\mint-facts.jsonl --grid   # paper replay terpadu: gate nyata -> fill paper -> bandingkan policy
node src/qa-report.ts       --journal-path data\discovered-events.jsonl --candles-dir data\candles              # laporan kualitas korpus (offline; --probe-failed N untuk diagnosis GT publik)
node src/refresh-facts.ts   --journal-path data\discovered-events.jsonl --facts-path data\mint-facts.jsonl     # P4′: sisi publik — otoritas mint (RPC publik) + likuiditas (GT); TIDAK menyentuh Helius
```

atau wrapper terjadwal `./scripts/run-harvest.ps1` / `./scripts/run-refresh-facts.ps1`. Suite penuh `node --test tests/*.test.ts` (222 tes, semuanya offline termasuk provider/gecko/store palsu dengan jam virtual) dan `pnpm typecheck` hijau pada commit terkini. **Peringatan interpretasi**: hasil grid minggu pertama belum bermakna statistik — sebagian kandidat `NO_DATA` (pool muda sengaja belum di-cache) dan `DATA_END` (posisi belum selesai saat cache berhenti); baca `analytics.resolvedTrades` dahulu sebelum menyimpulkan apa pun.

## Yang harus dikerjakan ke depan

1. **Siklus 24 jam penuh pertama dengan PC tetap sadar** (menunggu): siklus 21-22 Okt terpotong tidur PC 19:00-08:05 (tercatat fail-closed sebagai accept-gap 230.322 slot; sleep AC masih 60 menit atas keputusan user). Nilai yang diambil: laju jurnal penuh-hari, `closeCounts`/`gapScans` dengan backup OFF, dan hasil `mode:"audit"` pertama yang benar-benar tereksekusi (guard watermark-anchored terpasang 22 Okt; audit pertama muncul ±3 jam setelah sesi stream berikutnya mulai).
2. **Keputusan ekonomi Helius Free** — D′ **tervonis gagal** (17/17 rotasi simultan; backup default dikembalikan ke 0, commit 611c78b): gap-scan tetap ±1/rotasi (±520 kredit) tapi biaya event turun 2× tanpa backup → proyeksi ±38k/hari < cap 45k → 24/7 Free tetap feasible tanpa opsi (C); verifikasi proyeksi itu dengan angka harian penuh berikutnya. Opsi (B) rekonsiliasi RPC publik sudah **diukur mati** pada D1: kepadatan pump 38,5 signature/slot → gap tipikal 330 slot ≈ 12.700 transaksi ≈ ±12 jam/gap pada laju publik, vs gap datang tiap ±13 menit; library + parity harness-nya tetap dipertahankan sebagai alat ukur.
3. **Backtest pertama yang berarti** (±7–8 hari lagi saat jendela angkatan pertama tertutup, dan korpus bertambah harian): jalankan `--grid` penuh, bandingkan expectancy vs biaya churn per policy, putuskan granularity (candle 5m cukup atau perlu 1m/Birdeye). **Harness P1/P2 sudah siap 23 Okt** (`model-eval` + `qa-report` + modul cohorts/evaluate/qa) dengan angka pertama h24 enter-all: expectancy **-37%**, win rate 16%, median **-73%**, PF 0.38 (n=206 resolved) — dan filter momentum `first6h-green` sementara +83%/PF 4.3 (n=34) TAPI mengandung look-ahead (fitur 6 jam vs entri menit-1; lihat caveat docs/backtest-data-sources.md sebelum memakainya). **Grid skala penuh 26 Okt (n=893 simulated, 8 policy, 6–12h hold): SEMUA policy negatif** — mean -0.8% s/d -9.9%, median -20% s/d -50%, exit mix 569 STOP vs 260 TARGET vs 56 MAX_HOLD vs 8 DATA_END; paling tahan banting stop-ketat 25% (mean -1.47%) dan target-jauh 35/150/12h (-0.8%). Baca median + exit-reasons, bukan mean (satu outlier sub-sen menaikkan mean ke +1 juta % — PF/mean tidak bisa dipercaya sampai winsorize).
4. **Enrichment risiko nol-kredit**: ekstrak mint/freeze-authority dari transaksi yang toh sudah terverifikasi di jalur stream — **SELESAI 23 Okt** (parser + journal + gerbang stream; detail di docs/phase-4-discovery.md). Sisa: `LIQUIDITY_UNKNOWN` dan status revocation terkini butuh sumber query terpisah — putuskan nanti apakah via Helius (kredit) atau publik.
5. **Harness Q (selesai 26 Okt)**: momentum rules kini tradeable-jujur (`entryMode sixHours`, entri-setelah-6h), death = run 72 slot hilang/v0 (baseline nyata 82,7% mati ≤48 jam), expectancy/PF winsorized [-100,+1000] + reason error di log `harvest-failed`. Verdict awal h24-lagged (n=100 green): net winsorized **-1,0%** — edge momentum naif tidak terbukti. Kolom otoritas dari stream TIDAK akan terisi nyata pada scope graduated (realita tx migrate 28 Okt — lihat docs/phase-4).
6. **P4′ sidecar fakta (SELESAI 28 Okt)**: task harian `MemecoinBot Mint Facts` (07:45) mengisi `data\mint-facts.jsonl` dari sumber publik saja — `getMultipleAccounts` RPC publik (status otoritas mint TERKINI: COption mint/freeze) + pool detail GeckoTerminal (`reserve_in_usd`; pool delisted = null). Gerbang stream mengonsumsi fakta yang masih segar (`--facts-max-age-hours`, default 48) dengan reload-by-mtime; fakta lama/hilang tetap UNKNOWN (tidak pernah menebak). Threshold likuiditas gate: `--min-liquidity-usd` default **1000** → likuiditas known di bawah ambang = REJECT `LIQUIDITY_BELOW_MINIMUM`. Sesi stream berikutnya (restart alami) sudah memakainya; efek PASS nyata: kandidat yang punya fakta otoritas+likuiditas segar bisa lolos gate tanpa menunggu transaksi create-nya terlihat.
7. **Paper replay terpadu** — **v1 SELESAI 30 Okt** (`src/backtest/paper-replay.ts` + CLI `src/paper-replay.ts` / `pnpm backtest:replay`): jurnal → sidecar fakta → **gerbang risiko nyata** (runCycle/assessRisk + min-liquidity, fungsi yang sama persis dengan stream live) → filter screen → paper fills + policy grid + equity curve. **Tetap tanpa wallet, signer, atau transaksi**; agen LLM screener TIDAK dipanggil di replay (keputusan deterministik; integrasi agen = langkah terpisah yang butuh API key + biaya). Caveat snapshot likuiditas tercantum di output `replay-start`. Eksekusi live memerlukan desain dan peninjauan terpisah sesuai [audit arsitektur](docs/architecture-audit.md).
8. **Fakta time-series + penjaga operasi (30 Okt; model-eval ikut 2 Nov)**: replay default `--fact-selection nearest` — hanya snapshot sidecar TERDEKAT dengan waktu keputusan, hanya bila skew ≤ `--factsMaxAgeHours` (default 48); kohort lama tanpa fetch dekat-entry jujur dibaca UNKNOWN (statistik `factUsage` dilaporkan; `latest` tetap untuk deskriptif). **2 Nov: `model-eval` kini juga default nearest** (`260f1f1`) — konsekuensi jujur yang terverifikasi: rule berbasis fakta di d7 RESOLVED=0 (ent-397 `mint-authority-revoked` join-latest kemarin ternyata murni survivorship; fakta dekat-entry hanya ada utk kohort ≥29 Okt yang window d7-nya baru tertutup ±5-6 Nov). Budget fetch fakta: kohort ≤4 hari newest-first, backlog in-window oldest-first. Penjaga baru: timer audit stream kini bertahan antar-restart (`data/audit-state.json`; fire = interval − waktu sejak audit sukses terakhir, floor 60 dtk, bootstrap 20 mnt; **fix 3 Nov `a9cb0e4`**: seed hanya setelah stream-ready — boot di atas gap overnight membuat floor fire mid-startup dan no-op senyap), harvest punya deadline dalam proses (`--deadline-minutes`; wrapper default 150 menit — deadline fire bersih pertama 2 Nov) plus **`--priority recent`** (`ceb58df`, 2 Nov: newest-cohort-first — tanpa ini pool 26–30 Okt kelaparan selamanya di belakang ekor oldest-first; terbukti: malam yang sama coverage 29–30 Okt 0%→86-99%), dan wrapper facts/harvest fallback ke log timestamped bila OneDrive mengunci log sesaat. Metrik grid replay kini winsorized sejajar konvensi docs (`winsorizedAvgReturnPct` + `profitFactorWinsorized`).
9. **Item kecil menggantung**: aktifkan adapter GMGN (catatan kuota Phase 2) bila intelijen tambahan dibutuhkan; verifikasi retensi candle per granularity terhadap klaim provider; pertimbangkan backup kedua di luar OneDrive kantor bila kebijakan storage perlu.
