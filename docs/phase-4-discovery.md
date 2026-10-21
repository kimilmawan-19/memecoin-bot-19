# Phase 4: discovery baca-saja

Phase 4 menyediakan dua jalur baca-saja untuk mengubah transaksi Solana yang sudah `finalized` menjadi kandidat dan event discovery: poll manual legacy dan stream berfilter. Tidak ada wallet, signer, SDK trading, order, atau transaksi. CLI siklus utama tetap memakai fixture dan menghasilkan `SKIP`.

Jalur yang disarankan untuk discovery kontinu adalah **Helius Parsed Streams** untuk petunjuk kandidat, **`getTransaction` finalized** untuk bukti, dan **`getTransactionsForAddress` full** untuk gap/backfill. Jalur poll lama tetap dipertahankan untuk replay/offline.

## Aliran dan batas tanggung jawab

1. `HttpDiscoveryRpc` hanya menyediakan `getSignaturesForAddress` dan `getTransaction` melalui HTTPS. Semua permintaan memakai komitmen `finalized`; `getTransaction` memakai `jsonParsed` dan meminta dukungan versi transaksi sampai v1. Versi lebih baru harus ditinjau sebelum dinaikkan.
2. `DiscoveryPoller` membaca signature finalized terbaru untuk program Pump dan Raydium CPMM. Panggilan pertama menyimpan head sebagai cursor tanpa mengeluarkan histori. Panggilan berikutnya memproses transaksi sejak cursor, dari slot lebih tua ke lebih baru. Bila jumlah signature melewati batch, cursor backfill menyimpan `before`, anchor, dan head target sehingga run selanjutnya dapat melanjutkan pagination tanpa melewatkan rentang. Urutan antartransaksi dalam slot yang sama tidak dijamin; indeks kandidat tidak bergantung pada urutan tersebut.
3. `parseDiscoveryTransaction` menerima instruksi dengan `programId`, discriminator, posisi akun, dan status transaksi yang cocok. Log, nama token, dan metadata bukan bukti event. Instruksi CPI pada `innerInstructions` juga diperiksa.
4. `DiscoveryIndex` menyatukan event menurut mint, menyimpan evidence ID per instruksi, dan menerima urutan migrasi yang tiba sebelum event penciptaan. Raydium pool creation adalah sinyal pool Raydium; **bukan** bukti migrasi Pump. Migrasi Pump dipetakan ke PumpSwap.

Parser mengenali `create`, `create_v2`, `migrate`, `migrate_v2` dari [IDL Pump resmi](https://github.com/pump-fun/pump-public-docs/blob/main/idl/pump.json) dan `initialize`, `initialize_with_permission` dari [IDL Raydium CPMM resmi](https://github.com/raydium-io/raydium-idl/blob/master/raydium_cpmm/raydium_cp_swap.json). Posisi akun dan discriminator harus diaudit ulang setelah perubahan program. Hanya pasangan Raydium dengan tepat satu quote mint WSOL atau USDC yang menghasilkan kandidat. Pool lain tidak ditebak identitas mintnya.

## Discovery kontinu

`src/providers/solana/parsed-streams.ts` membuka WebSocket ke `wss://beta.helius-rpc.com` dan berlangganan dengan filter sisi server:

- Pump: `create`, `create_v2`, dan nama migrasi yang tersedia di katalog.
- Pump fallback migrasi: program Pump dengan `accounts.include` program PumpSwap. Ini menangkap migrasi yang namanya tidak dikenali katalog.
- Raydium CPMM: `initialize` dan `initialize_with_permission`.

Sebelum subscribe, `describeProgram` dipanggil di `wss://fs-beta.helius-rpc.com` untuk memastikan nama instruksi wajib ada dan menyimpan hash metadata program. Jika hash berubah, proses berhenti dan meminta review.

Notifikasi Parsed Streams hanya `confirmed` dan **bukan bukti**. Untuk setiap signature, `src/discovery/stream-session.ts` memanggil `getTransaction` dengan commitment `finalized`, memeriksa slot dan signature, lalu menjalankan `parseDiscoveryTransaction`. Data decoded dari stream (args, accounts, mint, summary, `blockTime`) tidak dipakai. Transaksi yang tidak menghasilkan event membuat stream berhenti tertutup.

`getTransactionsForAddress` dipakai untuk gap dan backfill. Adapter `src/providers/solana/helius-readonly.ts` meminta `transactionDetails: "full"` dengan filter slot finalized dan status `succeeded`, maksimum 1.000 transaksi per request (default 500). `src/discovery/reconcile.ts` memvalidasi pagination, urutan slot, signature, dan batas transaksi; kegagalan apa pun membatalkan reconcile tanpa memajukan checkpoint.

## Keandalan dan batasan

- Jalur poll legacy memproses paling banyak 50 signature baru per program, memakai halaman RPC maksimum 51 signature, respons RPC 512 KiB, timeout HTTP 10 detik, dan indeks 10.000 evidence/kandidat. Backfill berjalan satu halaman per pemanggilan; tidak ada loop otomatis yang menghabiskan kuota RPC.
- Cursor baru disimpan setelah semua sumber dibaca dan semua transaksi tersedia serta terurai. Saat RPC gagal atau transaksi belum tersedia, checkpoint tidak maju. Bila pagination tidak lagi bisa menemukan anchor/riwayat, poll gagal tertutup; proses tidak diam-diam melompat ke head. Selama anchor belum terlihat di halaman, slot anchor dibaca dengan satu `getTransaction` per program per poll. Halaman yang sudah lebih tua dari slot itu tanpa memuat anchor berarti provider melewatkan anchor, sehingga poll gagal tertutup alih-alih menelusuri seluruh riwayat program. Rentang slot setiap poll dilaporkan di `progress`.
- Stream menyimpan checkpoint v3 `{ committedSlot, programs, legacy }` secara atomik. `committedSlot` hanya maju setelah semua hint pada slot tersebut terverifikasi dan event ditulis ke output. Hint yang transaksi finalized-nya tidak tersedia setelah retry, slot-nya berbeda, atau tidak menghasilkan event membuat stream berhenti tertutup.
- Reconnect memakai backoff. Gap dihitung dari `committedSlot + 1` sampai head; jika melewati `--max-gap-slots` atau `--max-gap-credits`, proses berhenti dengan `GAP_BLOCKED` dan checkpoint tidak maju. Tidak ada lompatan diam-diam ke head.
- `scripts/run-helius-stream-loop.ps1` adalah supervisor restart untuk koneksi yang tidak stabil: tiap iterasi menjalankan `run-helius-reconcile.ps1 -AcceptGap` lebih dulu (downtime dicatat di `abandonedRanges`, tidak pernah membayar backfill penuh), lalu `run-helius-stream.ps1` dengan parameter yang sama. Kematian transien (koneksi putus, churn endpoint) restart otomatis dengan backoff (default 60 detik, dikalikan maksimum 8, dibatasi 900 detik). Loop berhenti untuk manusia bila: cap kredit harian tercapai (tunggu rollover hari UTC), `audit mismatch`, lock cursor masih dipegang/proses lain hidup (lock tidak pernah dihapus otomatis), error konfigurasi (exit 2), tiga kematian berturut-turut di bawah 60 detik, atau `MaxRestarts` (default 50) habis. Keluaran tiap iterasi ditelemetri ke `data/stream-loop/stream-loop-<utc>-iter<k>.log`. Jangan jalankan loop ini bersamaan dengan stream aktif — cek lock akan membuatnya berhenti tertutup. `Switch -DryRun` mencetak rencana perintah tanpa menjalankan apa pun.
- Event terverifikasi di-journal ke JSONL append-only (`src/discovery/event-journal.ts`) di samping checkpoint; dedup lintas restart by `evidenceId`, gagal tulis = batch batal sebelum checkpoint maju. Journal adalah korpus input backtest.
- Audit sampling berjalan setiap 24 jam secara default. `auditRecent` membandingkan evidence yang diterima stream pada jendela `auditSlots` (default 100) dengan scan penuh `getTransactionsForAddress`, memakai `auditLagSlots` (default 32) agar finalisasi sudah stabil. Pada scope `graduated`, perbandingan hanya memakai kind yang in-scope (migrasi + pool CPMM), sehingga create dari scan tidak memicu mismatch palsu. Event yang hilang dari stream atau event stream yang tidak ada di scan penuh membuat proses berhenti dengan `Parsed Streams audit mismatch; review required`; checkpoint tidak dimajukan oleh audit.
- Checkpoint lokal dan lock disimpan di `data/helius-discovery-cursors.json`; file tersebut diabaikan Git. Format v1/v2 tetap dapat dibaca, dan `helius:reconcile` menulis v3 setelah sukses. Jika proses dijalankan dari worktree sementara, gunakan `--state-path` untuk menunjuk checkpoint repo utama; lock mengikuti path yang sama. Kunci Helius tidak masuk checkpoint. Skrip PowerShell Windows dapat menyimpan kunci terenkripsi DPAPI per akun Windows; kunci tetap hanya dibuka dalam memori saat request.
- Timestamp memakai `blockTime` dari transaksi finalized. Jika tidak tersedia atau metadata transaksi rusak, proses gagal. Event hanya memberi kandidat; kelayakan token tetap `UNKNOWN` sampai intelijen dan risiko deterministik diverifikasi pada fase berikutnya.
- Endpoint WebSocket/HTTP divalidasi secara eksak. Jangan masukkan kredensial ke kode, fixture, log, atau URL yang dibagikan. URL dengan username/password, query, dan fragment ditolak. Isi error dan respons RPC tidak dicetak; signature lengkap tidak dicetak.

## Verifikasi

Jalankan `node --test tests/*.test.ts` dan `pnpm typecheck`. Tes baru untuk jalur ini:

- `tests/helius-reconcile.test.ts`: pagination full-history, estimasi kredit, checkpoint v3, monotonicity, dan proteksi v3 dari penulis legacy.
- `tests/transactions-for-address.test.ts`: query finalized, validasi halaman, dan pemisahan API key dari body.
- `tests/parsed-streams.test.ts`: katalog `describeProgram`, filter, notifikasi, dan penolakan program asing.
- `tests/stream-session.test.ts`: gap startup, watermark, schema drift, audit sampling, dan hint yang tidak terverifikasi.

Replay test lama tetap mencakup discriminator dan indeks akun IDL, CPI, data rusak, deduplikasi, migrasi sebelum penciptaan, urutan lintas program, gangguan RPC, paginasi backfill, migrasi cursor lama, dan transaksi yang belum tersedia. Fixture `fixtures/phase4-onchain.json` menyimpan **potongan instruksi publik** dari tiga transaksi finalized: [Pump create_v2](https://solscan.io/tx/5CSa7WnTAymTpGK44M661r8GdTCRbL4DXhMpK7WZeWKUoy1taFsThTAoHbzw6irYZbY15AQw48XNKzogNGFnbk9D), [Pump migration](https://solscan.io/tx/5zwJA9Ef2AeCU6szQaREHKZT3NfUUXP4exe6biw7D4fXYxUcT2WCpYSVuP2oFZgkeCGi4Ni16jbVSzrme6SRRVeF), dan [Raydium CPMM initialization](https://solscan.io/tx/4bveiR7H29FTCGXBcSw4hd1ErGhapEUKSau8nXxEnNckHr9V2ifWQGh1CyrhWwqRYMPeDVm3SNwFW9uXn2RB1i4q). Test merekonstruksi amplop transaksi minimal di memori; tidak ada request jaringan saat tes.

Journal event terverifikasi sudah tersedia (lihat butir di atas); replay kandidat historis dan engine backtest adalah pekerjaan Tahap 4 dengan sumber data yang diputuskan di [riset sumber data harga](backtest-data-sources.md) — model harvester cache lokal, bukan backfill. Saat ini checkpoint menjamin posisi pemrosesan dan journal menjamin korpus kandidat, belum ada simpanan candle. Jangan menghubungkan keluaran discovery langsung ke jalur trading.
