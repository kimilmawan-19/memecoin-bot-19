# Roadmap ke Live Pilot — target 1 Des (jadwal padat)

Status: 3 Nov 2026. Pilot start target **1 Des** (buffer: boleh molor 3–4 hari tanpa melanggar "Desember awal").
Ide utama kompresi: (1) **fusi A+B** — shadow forward-paper sekaligus validasi forward rule, dan (2) **jalur C paralel** — arsitektur live dibangun sejak hari pertama, bukan menunggu gate. Bottleneck yang tetap kalender: horizon 3–6h butuh T+1 per kohort-hari, security review tidak bisa dipercepat.

## Prasyarat (kalender bergantung pada ini)
| # | Kebutuhan | Deadline | Dampak kalau telat |
|---|---|---|---|
| P1 | Uptime: VPS ATAU laptop nyala terus (shadow butuh jam, bukan coding) | **6 Nov** | shadow bolong = data hilang; W4 kehilangan buffer |
| P2 | Helius paid tier (bukti kebutuhan: 3 Nov beta mati 5 sesi karena hiccup 5 menit) | **6 Nov** | pilot di atas endpoint beta = risiko eksekusi |
| P3 | Putusan nominal "uang yang siap hilang" (D1) | **6 Nov** | G1 tidak bisa memutuskan |
| P4 | Verdict hari 3–6 (tie-breaker hari ketiga) KOHEREN | **7 Nov** | **proyek berhenti di A dengan terhormat — schedule tidak relevan** |

## Minggu-demi-minggu (dua track paralel)

### W1 — 3–9 Nov: "bekukan & mulai"
- 3 Nov: tie-breaker hari ketiga (replay byDay universe Nov 2 penuh)
- 4–6 Nov: validasi forward hari-4..6 (horizon pendek bisa dinilai T+1)
- 6–7 Nov: **PRE-REGISTRASI** — rule set + threshold dibekukan tertulis di dokumen ini (kriteria sukses pilot ditulis SEKARANG, sebelum melihat hasil forward — anti moving-goalposts)
- 8–9 Nov: model scorecard v1 (walk-forward seluruh kohort-hari yang ada)
- PARALEL: desain arsitektur live + threat model kunci signing (doc review; nol kode trading)

### W2 — 10–16 Nov: "shadow jalan, executor dibangun"
- Shadow forward-paper: stack yang ada + rule frozen, harga real-time, fills dicatat (nol kode baru) — merangkap validasi forward Nov 10–16
- Implementasi jalur live: swap router (Jupiter/pump.fun), cap keras per-trade/per-day/hari-minggu, kill switch, key storage (DPAPI, mirror pola API key yang sudah ada), pre-trade verify
- Audit keamanan request keluar (api-connector/security pattern), eksekusi = read-only dulu (signing dibelakang flag mati)

### W3 — 17–23 Nov: "keringkan semua risiko tanpa uang"
- Shadow lanjut; rekonsiliasi harian live-quote vs fill
- **Dry-run mainnet end-to-end**: wallet burner isi $10–20 — sign + build + SIMULASIKAN submit (atau 1–2 dust swap manual Anda sendiri), semua guard diuji kecuali trading autonom
- Security review selesai — **kalau belum: pilot mundur, tanpa pengecualian** (satu-satunya item yang tidak bisa dipadatkan)
- 19 Nov: **G1** — Anda memutuskan dengan angka shadow vs kriteria pre-registrasi (contoh ambang: PF-winsor ≥ 1,15 net; gap slippage quote-vs-bar tidak mematikan edge; nol bug eksekusi)

### W4 — 24–30 Nov: "pemanasan"
- Shadow genap ±19 hari kalender — data regime paling panjang yang jadwal ini izinkan
- Final check pilot: config cap, monitoring, prosedur rollback; **kick-off bisa 27–29 Nov kalau semua hijau** (buffer untuk "1 Des")

### Pilot — 1–20 Des: cap-ketat, kill otomatis
- $1–5/trade, $20–50/hari, loss-cap mingguan $100; reconcile harian vs shadow
- **Auto-kill**: loss kumulatif > cap, ≥2 bug eksekusi, atau PF < 0,8 selama ≥50 trade → stop, evaluasi, bukan perkecil
- 20 Des: **D3** — scale bertahap ATAU tutup proyek dengan arsip bukti

## Apa yang dikorbankan kompresi ini (jujur)
1. Validasi forward murni ±7 hari (vs 14) — sisanya ditanggung pilot cap-kecil (rugi maksimum $100/minggu = harga sekolahnya)
2. Variasi regime lebih sedikit sebelum live — satu-satunya mitigasi: kill criteria pre-registered di atas
3. Weekend 7–8 Nov: PC off = 2 kohort-hari hilang dari shadow → P1 (VPS/nyala) jadi syarat, bukan opsional — keputusan ini beda dari kebijakan "testing phase no 24/7" karena phase-nya sudah bergeser

## Daftar keputusan Anda
- **D1 ≤6 Nov**: VPS + Helius paid + plafon loss ("uang hobi")
- **D2 19 Nov (G1)**: go/no-go signing key live
- **D3 20 Des**: scale atau tutup

Kill criteria pre-registrasi (pilot): PF-winsor < 0,8 di ≥50 trade; ≥2 eksekusi bug; slippage median > 2× asumsi shadow; loss cap minggu tercapai. Kriteria lulus G1 dan mulai pilot = kebalikannya, dihitung dari data shadow — angka persis ditulis di dokumen saat rule freeze (6–7 Nov).
