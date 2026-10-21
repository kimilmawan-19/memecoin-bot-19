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
