# WidgetFM — Handover Guide untuk New Conversation (`docs/HANDOVER.md`)

> Terakhir diperbarui: **2026-12-18** | Branch aktif: **`master`** (cutover TypeScript v2 selesai) | Arsip Python v1: branch **`legacy-python`**

---

## 1. Status Saat Ini (Snapshot Produksi)

| Komponen | Status | Detail |
|---|---|---|
| **Repo lokal & remote** | 🟢 Cutover Selesai (`master`) | Branch utama **`master`** kini menjalankan **WidgetFM v2 TypeScript** sepenuhnya (sinkron dengan `origin/master`). 8 file Python v1 (`*.py`, `requirements.txt`) sudah dihapus dari `master` dan diarsipkan di branch **`legacy-python`** (`09a4fa2`). Branch lama `typescript` sudah dihapus. |
| **Fly.io App** | 🟢 Running 24/7 | App: `widgetfm-rizuki`, **murni 1 machine** (`83ddde7c4442d8`, `wispy-cloud-3934`), region **`iad`**, `shared-cpu-1x:256MB`, stabil >1 minggu di produksi (image terbaru dari commit `12d70fc`). |
| **Turso Cloud DB** | 🟢 Active | Database **`widgetfm`** (`~642+` artis, `~9.966+` URL gambar aktif, `track_id_map`, `blacklisted_hashes`). Terhubung dari Fly.io dan juga dari `.env` lokal pemilik. |
| **Last.fm Playcount** | 🟢 Active (2-Key Failover) | `LAST_FM_USERNAME` & `LASTFM_API_KEYS` (2 key aktif) terpasang di Fly.io secrets. Primary `npcount` dari Last.fm, otomatis failover key #1 → key #2, lalu fallback ke stats.fm bila semua key gagal. |
| **Local Web Admin** | 🟢 Ready | `npm run admin` (`127.0.0.1:3000`, atau `--host 0.0.0.0` dengan `ADMIN_TOKEN`), dilengkapi modal **Edit URL** & **Add Manual** dengan builder **wsrv.nl** interaktif + live preview + auto-unwrap proxy CDN (`i0..i3.wp.com`, `/_next/image`, `/cdn-cgi/image`, Substack) + diagnosa error `wsrv.nl`. |

---

## 2. Hal Opsional yang Bisa Dilakukan Kapan Saja

1. **Audit / kurasi foto artis opsional** oleh pemilik sendiri via `npm run admin` (mis. tab `Empty` atau `Direct LFM`, atau blacklist foto yang kurang bagus).

---

## 3. Hal Kritis yang WAJIB Diingat Agent Baru

1. **JANGAN PERNAH membaca atau mencetak `.env`** (aturan privasi keras pemilik).
2. **`.env` lokal mengarah ke Turso produksi `widgetfm`!** Semua tes otomatis yang menulis ke DB **WAJIB** override `TURSO_DATABASE_URL=file:./dev.db` dan `TURSO_AUTH_TOKEN=unused-local`.
3. **JANGAN jalankan `npm start` lokal saat Fly.io sedang menyala** (double-PATCH ke Discord). Pause Fly.io dulu dengan `flyctl machine stop 83ddde7c4442d8 -a widgetfm-rizuki`, lalu nyalakan lagi dengan `flyctl machine start 83ddde7c4442d8 -a widgetfm-rizuki`.
4. **Setiap deploy ke Fly.io WAJIB pakai `--ha=false`** (`flyctl deploy --ha=false -a widgetfm-rizuki`) agar tidak muncul standby machine ke-2 yang membebani billing.
5. **JANGAN pernah force-push ke `master` atau menghapus branch arsip `legacy-python`** tanpa instruksi eksplisit pemilik.
6. Detail lengkap semua aturan ada di `AGENTS.md` (otomatis terbaca), arsitektur di `docs/PROJECT.md`, dan riwayat bug fix di `docs/CHANGELOG_WORK.md`.

---

## 4. Checklist Verifikasi Cepat untuk Agent di Percakapan Baru

Jika ingin memastikan kondisi terkini sebelum mulai bekerja:
```powershell
Set-Location E:\Bot\widgetfm
git branch --show-current
git status --short
flyctl machine list -a widgetfm-rizuki
flyctl logs --no-tail -a widgetfm-rizuki | Select-Object -Last 25
```

---

## 5. Template Prompt Siap-Pakai untuk Pindah ke New Conversation

Salin dan tempel prompt singkat ini saat memulai percakapan baru (cukup ganti bagian `[TUGAS BARU]`):

```text
Kita lanjutkan project WidgetFM di E:\Bot\widgetfm (branch `master`).
Baca dulu AGENTS.md, docs/HANDOVER.md, dan docs/PROJECT.md (serta docs/CHANGELOG_WORK.md jika butuh konteks riwayat fix) sebelum melakukan perubahan apa pun.
Patuhi seluruh aturan di AGENTS.md (terutama jangan baca .env, jangan mutasi Turso produksi saat tes, dan selalu deploy dengan --ha=false).

Tugas sekarang: [TULIS TUGAS / BUG / PERMINTAAN BARU DI SINI]
```
