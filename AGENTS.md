---
description: Mandatory engineering rules, privacy boundaries, architectural invariants, and operational guardrails for WidgetFM.
---

# WidgetFM — Agent Rules (`AGENTS.md`)

> File ini dibaca otomatis oleh coding agent di setiap percakapan baru pada repo `E:\Bot\widgetfm`.
> **Semua aturan di bawah bersifat WAJIB dan tidak boleh dilanggar tanpa persetujuan eksplisit dari pemilik repo.**
>
> Dokumen pendamping (baca saat mulai tugas baru):
> - Ringkasan project & arsitektur: `docs/PROJECT.md`
> - Daftar lengkap pekerjaan & riwayat commit: `docs/CHANGELOG_WORK.md`
> - Status terkini & panduan pindah percakapan: `docs/HANDOVER.md`

---

## 1. Keamanan, Privasi & Secrets (ZERO TOLERANCE)

1. **JANGAN PERNAH membaca, mencetak, atau memodifikasi file `.env` secara langsung** (termasuk lewat `read_file`, `Get-Content`, `cat`, `node -e`, atau log debug).
   - Hanya boleh membaca `.env.example` dan daftar *nama* secret via `flyctl secrets list -a widgetfm-rizuki` (bukan nilainya).
2. **JANGAN PERNAH menulis atau meng-commit secret/token/API key asli** ke file kode, dokumentasi `.md`, log, atau git commit (termasuk `BOT_TOKEN`, `TOPARTISTS_BOT_TOKEN`, `TURSO_AUTH_TOKEN`, `TURSO_DATABASE_URL` privat, `SPOTIFY_*`, `LASTFM_API_KEYS`, `ADMIN_TOKEN`).
   - Di log runtime, API key hanya boleh ditampilkan dalam bentuk masked (`xxxx…yyyy`, lihat `maskApiKey()` di `src/sources/lastfm.ts`).
3. **JANGAN PERNAH menjalankan tes otomatis yang melakukan write/delete/seed ke database Turso produksi.**
   - Karena `.env` lokal pemilik mengarah ke Turso produksi (`widgetfm`), setiap tes otomatis yang menyentuh DB **WAJIB** meng-override env var:
     ```powershell
     TURSO_DATABASE_URL=file:./dev.db
     TURSO_AUTH_TOKEN=unused-local
     ```
   - Pastikan output startup tes mencetak `Database : file:./dev.db` sebelum menjalankan operasi tulis apa pun.
4. **Local Web Admin (`admin/`)** bersifat lokal-only:
   - `admin/` **WAJIB** tetap berada di `.dockerignore` (tidak pernah ikut ter-build ke Docker image Fly.io).
   - Server admin **WAJIB** menolak start jika di-bind ke host non-loopback (`0.0.0.0` / IP LAN) tanpa `ADMIN_TOKEN` di `.env`.

---

## 2. Git, Branching & Cutover Guardrails

1. **Branch utama produksi TypeScript adalah `master`** (cutover dari `typescript` sudah selesai; kode Python v1 lama diarsipkan di branch `legacy-python`).
2. **JANGAN PERNAH force-push ke `master` atau menghapus branch arsip `legacy-python`** tanpa perintah eksplisit dari pemilik repo.
3. **JANGAN membuat/mengubah file di luar workspace `E:\Bot\widgetfm`** kecuali file scratch sementara di direktori scratch agent atau diminta secara eksplisit.
4. **Selalu jalankan verifikasi (`npm run build` / `npm run typecheck` + tes relevan)** sebelum commit & push.

---

## 3. Aturan Infrastruktur Fly.io

1. App produksi: **`widgetfm-rizuki`**, region **`iad`** (Ashburn, VA), spek **`shared-cpu-1x:256MB`**.
2. **WAJIB murni 1 machine saja** untuk menjaga tagihan tetap minimal (di bawah ambang tagihan Fly.io).
   - Selalu gunakan **`flyctl deploy --ha=false -a widgetfm-rizuki`** agar Fly.io tidak otomatis membuat standby machine tambahan.
   - Setelah deploy, selalu cek `flyctl machine list -a widgetfm-rizuki` untuk memastikan hanya ada 1 machine aktif.
3. **JANGAN menjalankan worker (`npm start` / `npm run dev`) di lokal bersamaan dengan machine Fly.io yang sedang `started`**, karena keduanya akan melakukan double-PATCH ke Discord.
   - Untuk pause sementara saat maintenance/tes lokal: `flyctl machine stop <id> -a widgetfm-rizuki` (jangan pakai `scale count 0` kalau cuma mau pause sebentar).
   - `npm run admin` (Local Web Admin) **aman** dijalankan bersamaan dengan Fly.io tanpa perlu mematikan Fly.io.

---

## 4. Invarian Arsitektur & Perilaku Produk (JANGAN DIRUSAK)

1. **Zero `discord.js` & Zero `imgfixer`/Pillow**:
   - WidgetFM v2 murni menggunakan Node.js 22 native `fetch` + raw REST `PATCH` ke Discord (`src/discord.ts`). Jangan menambahkan dependency berat yang tidak perlu.
2. **Discord PATCHer Guarantees (`src/discord.ts`)**:
   - **Serialized per-widget** + **E2 trailing-edge coalescing** (selalu kirim snapshot terbaru, bukan yang basi).
   - **E3 monotonic sequence** + **E7 full-field fingerprint diff** terhadap `lastAckedFingerprint` (gagal PATCH tidak boleh dianggap terkirim; setiap perubahan field termasuk `npcount` dan `lsstat*` wajib memicu PATCH).
   - **E4 429 cooldown**: patuhi `Retry-After + 0.5s` pada HTTP 429.
   - **E8 independent loops**: loop Listening Stats (`LS`) dan Top Artists (`TA`) berjalan independen tanpa saling memblokir.
3. **Anti-Bot & Scrape Ethics (`src/imagePool.ts`)**:
   - **JANGAN PERNAH** mencoba membypass CAPTCHA, Fastly Client Challenge (`/_fs-ch-`), atau anti-bot gate apa pun.
   - Scraper galeri Last.fm `/+images` **WAJIB** fail-fast (`LASTFM_TIMEOUT_MS = 3500`, 0 retry, `LASTFM_COOLDOWN_MS = 15m` circuit breaker saat challenge/406) lalu jatuh cepat ke parallel fallback (`FALLBACK_TIMEOUT_MS = 2500`).
4. **Anti-Homonym Artist Image Rule (`src/imagePool.ts`, `src/sources/spotify.ts`)**:
   - **JANGAN** menambahkan kembali Deezer fallback (pernah salah artis homonim seperti `morgen`).
   - Resolusi foto artis Spotify wajib mengutamakan exact ID (`getArtistImageById` / `getArtistImageByTrackId`) dan fallback pencarian nama wajib **strict exact match** (case-insensitive).
5. **Image Pool Persistence & Health (`src/db.ts`, `src/imagePool.ts`)**:
   - Pool artis yang berhasil ditemukan bersifat **permanen** (`IMAGE_CACHE_TTL_DAYS = 0`, `expires_at = NULL`).
   - Pool kosong / gagal otomatis retry tiap **10 jam** (`EMPTY_POOL_RETRY_MS = 10h`).
   - Cache in-memory ber-TTL **5 menit** (`IMAGE_CACHE_MEM_TTL_MS`) agar edit dari Web Admin di Turso langsung aktif di Fly.io tanpa restart.
   - Blacklist foto Last.fm wajib berdasarkan **32-char MD5 hash** di tabel `blacklisted_hashes` agar re-scrape tidak pernah memasukkan ulang foto yang sudah diblacklist.
   - Pemilihan gambar (`pickWorkingUrl`) **WAJIB** memverifikasi `200 image/*` dalam 2 fase (Pass 1: utamakan URL pool asli / `wsrv.nl` persegi via `GET` + cancel body timeout `5.5s` dengan paralel race jika kandidat #1 gagal; Pass 2: hanya jika semua kandidat Pass 1 gagal, fallback ke URL direct persegi aman seperti Last.fm `avatar300s` `300×300`, tidak pernah raw `770x0` horizontal atau fanart 16:9; Pass 3: jatuh ke fallback cover art).
6. **`bannermini`, `bannerwidgettop` & `Last Played` Priority (`src/loops/listeningStats.ts`)**:
   - `bannermini` fallback saat artis tidak punya foto **WAJIB** memakai cover art langsung dari **Lanyard / Spotify** (bukan dari stats.fm).
   - Transisi `Now Playing → Last Played` **WAJIB** mempertahankan metadata & cover art live terakhir (`lastLiveTrack`) serta tetap menahan lagu yang sedang di-pause saat `stats.fm /streams/current` expired dan jatuh ke `/streams/recent` yang `endTimeMs`-nya lebih tua daripada `lastLiveTrack.seenAtMs`, plus mendeteksi lagu paused di Spotify pada cold start (`progressMs >= 30s`) dan memakai `GET /v1/tracks/{id}` (`getTrackById`) sebelum jatuh ke search berbasis nama.
7. **Track Playcount (`npcount`) Priority (`src/sources/lastfm.ts`, `src/loops/listeningStats.ts`)**:
   - **Primary:** Last.fm `track.getInfo` (`userplaycount`) dengan **multi-key automatic failover** (`LASTFM_API_KEYS`: key #1 → key #2 → dst., cooldown 6 jam untuk key invalid/expired `error 10/26/4`, cooldown 2 menit untuk rate-limit `error 29/429`).
   - **Primary Artist Order:** Spotify / Lanyard **SELALU** diutamakan di atas stats.fm (karena stats.fm kadang membalik urutan artis collab, mis. `Chris James, dee holt` vs `dee holt, Chris James`). Untuk collab yang mengembalikan `0` play di artis #1, wajib cek artis kandidat lainnya.
   - **Fallback:** Jika Last.fm tidak dikonfigurasi, semua key mati, atau track tidak ditemukan di Last.fm → otomatis jatuh ke stats.fm 5-layer `getTrackPlayCount`.
   - `npcount` harus refresh saat: ganti lagu, lagu di-repeat (`Lanyard startTs` berubah), dan berkala tiap 60 detik (`LS_SLOW_INTERVAL_MS`) baik saat `Now Playing` maupun `Last Played`.

---

## 5. Catatan Lingkungan Windows (PowerShell 5.1 & Node v24)

1. Shell lokal adalah **Windows PowerShell 5.1** (bukan bash): jangan gunakan `&&` atau `||`; gunakan `;` dan cek `$LASTEXITCODE`.
2. **Quirk `npx tsx -e` di Windows**: bisa hang tanpa selesai. Gunakan `node --input-type=module` terhadap `dist/` atau file script `.mjs` di folder scratch.
3. **Quirk Node v24 + `@libsql/client` SQLite lokal (`file:./dev.db`)**: memanggil `process.exit(0)` secara sinkron tepat setelah `db.close()` memicu assertion libuv `UV_HANDLE_CLOSING`. Biarkan event loop keluar alami setelah `server.close()` + `db.close()` (boleh tambah fallback `setTimeout(() => process.exit(0), 1500).unref()`).
4. Komunikasi dengan pemilik repo dilakukan dalam **Bahasa Indonesia yang ringkas dan jelas**, kecuali diminta lain.
