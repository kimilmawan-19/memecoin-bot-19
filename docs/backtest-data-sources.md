# Sumber data harga untuk backtest (riset Tahap 3)

Dokumen ini memutuskan dari mana korpus backtest memperoleh candle harga untuk kandidat di
journal (`data/discovered-events.jsonl`, skema `v:1`). Semua klaim di bawah berasal dari
dokumentasi publik per 19–20 Okt 2026; butiran bertanda **[verifikasi empiris]** harus diuji
dengan request kecil sebelum dianggap pasti. Riset ini tidak memakai API key apa pun.

## Kebutuhan yang diturunkan dari journal

| Kind event | Data dibutuhkan | Catatan kunci |
|---|---|---|
| `PUMPSWAP_MIGRATED` | candle pool PumpSwap (kolom `pool` ada) | fase pra-migrasi = bonding curve, bukan pool |
| `RAYDIUM_POOL_CREATED` | candle pool CPMM (kolom `pool` ada) | `pool` tersedia sejak awal |
| `TOKEN_CREATED` | TIDAK ada DEX pool saat create | histori pra-kelulusan tidak tersedia dari penyedia candle manapun |

Implikasi struktural: **backtest MVP hanya bisa menilai strategi yang entry pada/ setelah
kelulusan** (migrasi + pool creation). Model "beli mint sedini mungkin" butuh replikasi
bonding-curve Pump dari data on-chain — fase tersendiri, di luar cakupan dokumen ini.

## Kandidat sumber

### GeckoTerminal Public API — DIPILIH (primer)

- Sumber: <https://apiguide.geckoterminal.com/> dan <https://api.geckoterminal.com/docs/>
- OHLCV per **pool address** (kolom `pool` journal langsung cocok), timeframe `day|hour|minute`,
  parameter agregasi (`aggregate=1|5|15` untuk menit). **Terverifikasi empiris 21 Okt 2026**:
  respons memakai field `attributes.ohlcv_list` dengan nilai numerik (bukan `ohlcv` string seperti
  docs lama), `limit=1000` diterima, `before_timestamp` per-paging, pool tidak dikenal → HTTP 404.
- Public: ±30 request/menit, tanpa API key; retensi OHLCV sampai ±6 bulan **[verifikasi empiris
  per granularity — masih terbuka; harvester mengurangi ketergantungan pada retensi]**.
- Endpoint pencarian pool per token (mint → pools) tersedia untuk kasus `pool` null.
- Batas: pool yang likuiditasnya hilang bisa berhenti terindeks → **bias survivorship nyata**
  untuk mint mati. Mitigasi di bawah (harvester, bukan backfill).

### Birdeye Data API — fallback (berbayar)

- Sumber: <https://data.birdeye.so/docs/data-api/price-ohlcv>
- Keluarga terlengkap: OHLCV V3 per token/pair/base-quote dengan interval sampai `1s/15s/30s`,
  historical price per unix-time, plus **Liquidity OHLC** (berguna untuk simulasi slippage/
  eksekusi yang realistis).
- Rate limit mengikuti paket API key (berbayar; level gratis tidak terdokumentasi jelas).
- Pakai hanya jika granularity 1 menit di GeckoTerminal terbukti tidak cukup.

### Ditolak sebagai sumber candle

- **Jupiter Price API v3** (<https://developers.jup.ag/docs/price>): FAQ eksplisit —
  TIDAK menyediakan harga historis; hanya harga terkini + `priceChange24h`; mint yang tidak
  traded 7 hari terakhir **dihilangkan dari respons** (bias survivorship ekstrem). Berguna
  nanti hanya untuk snapshot harga live, bukan backtest.
- **DexScreener API** (<https://docs.dexscreener.com/api/reference>): spot pairs saja; tidak ada
  endpoint OHLC/histori (dikonfirmasi juga oleh pembanding pihak ketiga).
- **pump.fun frontend chart API**: tidak terdokumentasi resmi, rawan berubah/blokir — tidak
  layak jadi fondasi korpus.

## Keputusan desain: candle HARVESTER, bukan backfill

Karena retensi penyedia terbatas dan pool mati bisa hilang dari indeks, strategi korpus:

1. Journal = daftar kandidat + waktu kelulusan (sudah ada sejak Tahap 2).
2. **Harvester** mengambil candle 1m/5m untuk setiap pool baru SEGERA setelah event (mis.
   T+1d dan T+7d), menyimpan cache append-only di `data/candles/<pool>/...jsonl`.
3. Backtest membaca cache lokal — deterministik, offline, tidak peduli berapa lama korpus
   dikumpulkan, dan kebal terhadap hilangnya pool dari indeks publik.

Harvester harus sopan: antre ≤30 req/menit, retry backoff, gagal simpan = skip kandidat
tercatat (jangan diam-diam), dan hanya GET ke endpoint publik (tidak menyangkut Helius
credits sama sekali).

## Langkah berikutnya (Tahap 4)

1. `src/backtest/candles.ts`: tipe `Candle`, port `CandleSource`, loader cache `data/candles/`.
2. `src/backtest/replay.ts`: engine pure-function — entry pada close candle pertama setelah
   event (slippage bps tetap), exit policy (stop, target, max-hold), metrik per kandidat +
   agregat (win rate, expectancy, PnL, drawdown, alasan exit, dan status `no-data` eksplisit
   supaya mint mati tidak terhitung lenient).
3. `scripts/harvest-candles.ts` (GeckoTerminal public, dengan throttle) +
   `scripts/backtest.ts` (offline murni, provider ter-inject untuk tes).
4. Semua tes offline dengan data sintetis; tidak ada request jaringan di `node --test`.

## Harness model-eval & QA (23 Okt)

5. `src/backtest/cohorts.ts`: label kohort (entry konvensi replay: close bar pertama setelah
   occurred+60s; return h24/h48/d7 HANYA bila horizon benar-benar terobservasi — tanpa
   interpolasi ekor; maxDD/MFE/MAE window 7d; death = 72 bar v=0 berturut setelah grace 2 jam)
   dan fitur (first-hour volume, decay ratio, first6h return, jam UTC, kolom otoritas).
6. `src/backtest/evaluate.ts`: `evaluateCohorts` 8 baseline rule (predicate murni atas row)
   dengan metrik resolved-only (win rate, gross/net expectancy, median, PF, death rate,
   median MFE/MAE) plus breakdown per hari kohort (konsistensi walk-forward deskriptif).
7. `src/backtest/qa.ts` + CLI `src/model-eval.ts` / `src/qa-report.ts`: histogram jam UTC
   (bias jam bangun), kontinuitas candle, rekonsiliasi jurnal↔cache (fetched/exhausted/
   missing/young/absent), probe opsional GT publik ber-cap untuk diagnosis pool absen.

**Caveat interpretasi yang WAJIB dibaca sebelum memakai angka ini** (semuanya terbukti di
run pertama 23 Okt pada 384 pool):

- ~~Aturan `first6h-green` dkk mengandung look-ahead~~ **DIPERBAIKI 26 Okt (Q1):** setiap aturan yang memakai fitur 0–6 jam kini di-evaluate dari **entry2** (bar pertama setelah occurred+6h — `entryMode: 'sixHours'`). Verdict data nyata h24-lagged: `first6h-green` n=100, winsorized gross +1,49% → **net -1,01%, PF-winsor 1,05, median -1,04%** — edge momentum naif HILANG saat diuji jujur. Filter lain ikut mati: `trade-density-ok` -20%, `alive-at-6h` -4,4%, `green-and-dense` -12,2% net.
- ~~`deathRate48h ≈ 0` karena GT tidak memancarkan bar v=0~~ **DIPERBAIKI 26 Okt (Q2):** death kini = run ≥72 slot grid yang HILANG dari deret (atau v=0) setelah grace 2 jam, hanya di dalam span terobservasi (ekor data ≠ kematian). Baseline nyata: **82,7% pool mati ≤48 jam** (enter-all), 67% pada kohort green-6h, 45% pada green-and-dense — filter cohort menurunkan death rate tapi tidak membalik expectancy.
- **Winsorisasi (Q3, 26 Okt):** mean/PF per-trade di-cap [-100%, +1000%] dan dilaporkan berdampingan (`winsorizedExpectancyPct`, `profitFactorWinsorized`) — satu entri sub-sen menaikkan mean ke +739.826% dan tidak ada yang boleh membacanya mentah; angka yang bisa dipercaya adalah winsorized + median.
- **Coverage 6% median = kombinasi realitas dan artefak**: pump lama yang setengah mati hanya
  punya bar saat ada trade (realita), tapi survivorship juga berperan — hanya pool yang masih
  ter-index GT yang ter-harvest; yang mati hari-1 mungkin tak pernah kembali (bias optimis
  pada ekor metrik).
- **Sidecar-join point-in-time (28 Okt, terbukti empiris):** `model-eval --facts-path` mengisi features dari snapshot fakta yang diambil HARI INI, sedangkan event kohort bisa berumur berhari-hari. Run pertama membuktikannya: `liquidity-ge-1k` (n=193) median h24 **-95,9%**, winsor -60,8% — "pool likuid hari ini" justru cohort terlama yang di-fetch duluan (oktan 21 yang sudah 7 hari membusuk tapi masih punya sisa likuiditas). Baca aturan fakta-sidecar di `model-eval` (join `latest`) tetap sebagai statistik deskriptif kohort. **DIPERBAIKI 30 Okt (B):** `paper-replay` kini default `--fact-selection nearest` — hanya snapshot sidecar terdekat dengan waktu keputusan dan hanya bila skew ≤ `--facts-max-age-hours` (default 48); kohort tanpa fetch dekat-entry dibaca UNKNOWN, bukan meminjam snapshot seminggu kemudian (`factUsage` ikut dilaporkan tiap run). **2 Nov: `model-eval --fact-selection nearest` juga jadi default** (`260f1f1`) — akibatnya rule fakta di d7 resolved=0 dan itu BENAR: fakta dekat-entry tak bisa lagi eksis untuk kohort yang fetch-nya terjadi seminggu kemudian; rule fakta baru akan teresolve saat kohort ≥29 Okt matang (±5-6 Nov). otoritas revoked bersifat permanen (aman dari efek ini); likuiditas tidak.
- `enter-all` h24 (baseline honest; per 28 Okt n=771 resolved: median -88%, winsor -48%) tetap acuan semua aturan lain — nilai vs baseline dengan n dan resolved yang dilaporkan.
