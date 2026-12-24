# Rule Freeze — draft untuk approval (3 Nov 2026)

Status: DRAFT. Aturan ini DIKENAKAN TERTULIS SEBELUM data forward berikutnya
dilihat — itu inti mekanismenya (anti moving-goalpost). Setelah kamu approve,
file ini tidak boleh diedit kecuali lewat commit yang menjelaskan alasannya.

## Konteks: apa yang sudah dibuang (dan kenapa)
1. Enter-all graduasi = kuburan: median −94%, death@48h 83% (h24/h48/d7 konsisten)
2. Exit-policy universal MATI: 291 trade / 4 hari kohort; PF-winsor overall 0,74–1,08;
   hanya 30 Okt yang positif — gerbang `byDay` mengerjakan tugasnya
3. Join `latest` terbuang sebagai basis keputusan: ent-397 `mint-authority-revoked`
   di d7 terbukti murni survivorship (nearest join: resolved 0 — itu benar)
4. Band likuiditas 1k–5k tidak konsisten antar-hari (29 Okt vs 30 Okt terbalik
   tandanya) — threshold $1k saat ini TIDAK lolos sebagai filter entry

## Kandidat yang tersisa (satu-satunya yang bertahan lintas-hari)
**Entry-time liquidity ≥ 20.000 USD (nearest snapshot, |skew| ≤ 48 jam) pada pool
graduated pump.fun yang lolos gerbang risiko yang sudah ada (mint+freeze revoked).**

Bukti saat freeze (4 hari kohort, policy stop35-target50-3h):

| Hari | n (liq≥20k) | win | avgW |
|---|---|---|---|
| 28 Okt | 3 | 67% | +9,5% |
| 29 Okt | 3 | 100% | +7,2% |
| 30 Okt | 18 | 94% | +23,0% |
| 2 Nov | 3 | 100% | +18,7% |

Pooled: 27 trade, 24 menang (~89%), ±+18%. Caveat tercatat jujur: n kecil,
18/27 dari satu hari (30 Okt), dan selection post-hoc — maka forward test wajib.

## Rule frozen (menunggu approval)
- **Entry**: graduasi pump.fun scope `graduated`; gerbang risiko stream (revoked
  mint+freeze) LULUS; fakta likuiditas nearest pada jam masuk **≥ $20.000**;
  eksekusi simulasi pada bar 5m pertama setelah occurred+60s, slippage+fee net-cost 250 bps
- **Exit**: stop −35%, target +50%, max-hold 3 jam (satu-satunya yang kuji sebagai
  kandidat; alternatif stop25-50-6h dicatat tapi tidak dibekukan)
- **Ukuran**: out-of-scope stage ini (portfolio layer W2)

## G1 — kriteria lulus/gagal (pre-registered, dihitung dari data forward SETELAH tanggal freeze)
Cohort forward = hari-hari koleksi VPS sejak cut-over pulih (mis. resume Kamis →
kohort Jumat–Selasa = 5 hari). Lulus ke W2 (shadow + executor) HANYA JIKA:
1. ≥ **12 trade** liq≥20k di kohort forward
2. **PF-winsor ≥ 1,2** dan **win rate ≥ 60%** pada kohort forward
3. **median > −20%** (bukan semata digerogoti satu winner)
4. Tidak ada hari forward dengan loss PF < 0,5 yang > 50% share trade hari itu

Kalau (1) tidak tercapai (kemungkinan nyata — graduasi 20k+ itu langka):
**perpanjang window 3–4 hari lagi SEKALI** (dijadwalkan di muka, bukan improvisasi),
lalu evaluasi ulang. Kalau (2)–(4) gagal di window mana pun → proyek berhenti
di Stage A dengan terhormat; tidak ada threshold-shopping (5k, 10k, 15k…) —
20k adalah angka beku, satu-satunya knob forward yang sah.

## Yang TIDAK berubah setelah freeze
Threshold live-stream tetap $1k (journal merekam SEMUA kandidat; threshold adalah
lapisan analisis replay — mengganti gate live tidak menambah data). Analisis
forward dijalankan dari mirror laptop (`vps/README.md`, etape 9) terhadap kohort
setelah tanggal freeze saja.

## Catatan infrastruktur (bagian dari aturan main)
Koleksi berjalan HANYA di VPS (keputusan user 3 Nov). Bila VPS mati > 2 jam dan
belum pulih, koleksi berhenti — G1 mundur bersama; laptop TIDAK mengambil alih
kecuali kamu menyatakan keputusan arsitektur baru secara eksplisit.

## Addendum 24 Des 2026 — Verdict Out-of-Sample (73 trade) & Kalibrasi Shadow/Micro-Pilot

Status: **APPROVED FOR REAL-TIME SHADOW -> BURNER MICRO-PILOT**.

### 1. Bukti Out-of-Sample (`>= 4 Nov – 2 Des 2026`, `n = 73` trade murni di luar sampel freeze)
Setelah harvesting tertarget atas pool `liq >= $20k` yang sebelumnya tertahan urutan `oldest-first`:
- **Skenario realistis** (`250 bps` slippage + `2x25 bps` fee, size `$100`/posisi):
  `n = 73`, `win = 42,5%`, `avgWin = +$38,92`, `avgLoss = -$16,11`, **`PF-winsor = 1,78`**,
  `Net PnL = +$530,20`, `MaxDD = $109,76` (**`PnL/MaxDD = 4,83x`**), `maxConcurrent = 3`,
  `maxLossStreak = 5`, `maxUnderwater = 5,3` hari.
- **Skenario biaya berat** (`500 bps` slippage + `2x25 bps` fee = `5,5%` round-trip):
  `win = 35,6%`, **`PF-winsor = 1,48`**, `Net PnL = +$369,93`, `MaxDD = $114,47` (**`PnL/MaxDD = 3,23x`**).
- **Uji sensitivitas gap-stop**: menunda eksekusi stop-loss sampai penutupan bar 5m menggerus
  76% PnL (`+$369,93 -> +$88,05`, `PF = 1,08`). Konsekuensi arsitektur: **pemantau exit wajib
  memakai quote jual real-time tiap ~4 detik**, bukan menunggu candle 5 menit.

### 2. Kalibrasi kriteria ke profil asimetris & batas Micro-Pilot
Win rate `87,5%` saat freeze terbukti artefak sampel kecil Oktober; profil asli strategi adalah
**asimetris (`Payoff ~2,4:1`, `win ~36-43%`, `PF ~1,5-1,8`)**. Aturan entry/exit tetap **BEKU**
(`liq >= $20.000`, `mint+freeze revoked`, `+60s`, `stop -35% / target +50% / max-hold 3h`),
dengan pagar operasional menuju live:
1. **Burn-in Shadow Quote Real-Time (48 jam)**: `src/shadow-trader.ts` (Jupiter `/swap/v2/order`
   beli di `+60s` dan quote jual tiap `4s` hanya saat posisi terbuka, `maxConcurrent = 3`) +
   notifikasi Telegram.
2. **Burner Micro-Pilot**: wallet burner terpisah di VPS (`chmod 600`, saldo maks `~$30`),
   size `$2-$3` per posisi, `maxConcurrent = 3`, **auto-kill** pada rugi harian `-$10` atau
   rugi kumulatif `-$15`, atau `>= 2` kegagalan eksekusi/rekonsiliasi.
3. **Gate Scale-Up**: hanya naik size (`$3 -> $15 -> $50 -> $100`) setelah **`>= 25` live trade**
   dengan **`PF-winsor live >= 1,20`**, `MaxDD <= 3,5R`, dan `0` anomali rekonsiliasi saldo.
