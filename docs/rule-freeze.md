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
