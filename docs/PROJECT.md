# WidgetFM — Project Overview & Architecture (`docs/PROJECT.md`)

**WidgetFM (v2.0 — TypeScript)** adalah worker standalone untuk memperbarui **Discord Custom Profile Widgets** secara real-time untuk dua aplikasi Discord:
1. **Listening Stats Widget (`LS`)** — status `Now Playing` / `Last Played`, judul lagu, artis, album artwork (`bannerwidgettop`), track playcount + album (`npcount`), foto artis di mini profile (`bannermini`), 6 slot statistik listening (`lsstat1..6`, `lslabel1..6`), dan mini stat (`lsmini`).
2. **Top Artists Widget (`TA`)** — Top 5 artis beserta foto, menit didengarkan, dan genre, berotasi otomatis antar rentang waktu (**All Time → 6 Months → 30 Days**) setiap 25 detik.

---

## 1. Tech Stack

- **Runtime:** Node.js 22+ (`type: "module"`, ESM)
- **Bahasa:** TypeScript 5.7 (`strict: true`, `noUncheckedIndexedAccess: true`)
- **Database:** Turso / libSQL via `@libsql/client` (produksi memakai remote Turso `libsql://...`; lokal default ke `file:./dev.db`)
- **HTTP & Discord:** Node.js native `fetch` (zero `discord.js`, zero Pillow/imgfixer)
- **Image Transform / Crop:** `wsrv.nl` (dengan verifikasi health + auto-unwrap fallback ke URL direct bila `wsrv.nl` error)
- **Hosting 24/7:** Fly.io (`widgetfm-rizuki`, region `iad`, 1 machine `shared-cpu-1x:256MB`, image `node:22-slim` ~105 MB)
- **Local Web Admin:** Node built-in `http` server + single-file HTML dark UI (`admin/`, zero dependency tambahan, tidak ikut ke Docker image)

---

## 2. Struktur Direktori

```text
E:\Bot\widgetfm\
├── AGENTS.md                   # Rules wajib untuk coding agent (auto-loaded)
├── docs/
│   ├── PROJECT.md              # Dokumen ini — arsitektur & referensi teknis
│   ├── CHANGELOG_WORK.md       # Riwayat lengkap semua fitur & bug fix
│   └── HANDOVER.md             # Ringkasan handover & prompt untuk new conversation
├── src/                        # Kode produksi TypeScript (dikompilasi ke dist/)
│   ├── index.ts                # Entrypoint: inisialisasi DB, startup log, 2 loop independen
│   ├── config.ts               # Env vars, interval polling, konfigurasi 6 slot stat, timeout
│   ├── db.ts                   # Koneksi @libsql/client, DDL schema, helper normalisasi & hash
│   ├── http.ts                 # fetchWithTimeout, parseRetryAfterMs, sleep
│   ├── discord.ts              # DiscordWidgetPatcher (serialized, E2/E3/E4/E7)
│   ├── imagePool.ts            # DB + 5m Map cache, fail-fast Last.fm, parallel fallback, pickWorkingUrl
│   ├── npcount.ts              # Formatter subtitle npcount (Play/Plays, 1st Play, trim album)
│   ├── loops/
│   │   ├── listeningStats.ts   # Loop Listening Stats (fast 20s / slow 60s)
│   │   └── topArtists.ts       # Loop Top Artists (rotasi 25s: lifetime → months → weeks)
│   └── sources/
│       ├── statsfm.ts          # stats.fm API v2 (lifetime stats, streams, top artists, 5-layer trackId)
│       ├── lastfm.ts           # Last.fm API v2 (multi-key failover, real-time track.getInfo + collab)
│       ├── lanyard.ts          # Lanyard API (Discord Spotify Rich Presence live)
│       └── spotify.ts          # Spotify Web API (OAuth live/recent, exact track/artist by ID, search)
├── admin/                      # Local Web Admin (Step 7 Opsi A — excluded from Docker)
│   ├── server.ts               # HTTP API + auth guard non-loopback (ADMIN_TOKEN)
│   └── index.html              # Dark UI: filter, blacklist hash, modal Edit URL & Add Manual + wsrv.nl builder
├── scripts/
│   ├── seed-images.ts          # Seeder idempoten image_cache.json → SQLite/Turso (casing merge)
│   └── spotify-auth.ts         # OAuth helper satu kali untuk mendapatkan SPOTIFY_REFRESH_TOKEN
├── Dockerfile                  # Build production image node:22-slim (~105 MB)
├── .dockerignore               # Mengecualikan .env, admin/, scripts/, docs/, *.py, dev.db*
├── fly.toml                    # Konfigurasi Fly.io (widgetfm-rizuki, region iad, 256MB, 1 CPU)
├── package.json                # Dependencies & npm scripts
├── tsconfig.json               # Konfigurasi tsc (rootDir: src, outDir: dist)
├── .env.example                # Template environment variables
├── README.md                   # Dokumentasi publik repo
├── deploy_flyioEN.md           # Panduan deploy Fly.io (EN)
├── deploy_flyioID.md           # Panduan deploy Fly.io (ID)
└── image_cache.json            # Arsip seed awal pool gambar artis (946 raw keys → 925 unique)
                                # (Kode Python v1 lama diarsipkan di branch `legacy-python`)
```

---

## 3. Arsitektur Alur Data & Prioritas Sumber

### A. Status Playback, Metadata & Album Art (`bannerwidgettop`)
1. **Now Playing:**
   - **Priority 1:** Lanyard (`USER_ID`) — memberikan lagu, urutan artis asli Spotify, nama album, cover art 640×640, `spotify.track_id`, dan `timestamps.start` (untuk deteksi repeat).
   - **Priority 2:** Spotify `/me/player/currently-playing` (OAuth).
   - **Basis:** stats.fm `/streams/current` & `/streams/recent`.
2. **Transisi `Now Playing → Last Played`:**
   - **Layer 1 (`lastLiveTrack` + `endTimeMs`):** Mempertahankan metadata & cover art live terakhir jika cocok dengan `sf`, **atau** jika `stats.fm /streams/current` expired selama pause panjang lalu jatuh ke `/streams/recent` yang `endTimeMs`-nya lebih tua daripada `lastLiveTrack.seenAtMs` (mencegah widget mundur ke lagu sebelumnya saat lagu di-pause sebelum detik terakhir). Otomatis dilepas ketika ada stream selesai lebih baru (`artKey` mencakup `endTimeMs`).
   - **Layer 2 (`getCurrentlyPlaying` paused + `getRecentlyPlayed`):** Pada cold start, memeriksa lagu yang sedang di-pause di Spotify (`progressMs >= 30s`) sebelum jatuh ke `/me/player/recently-played`.
   - **Layer 3 (`getTrackById`):** Spotify `GET /v1/tracks/{sf.spotifyId}` untuk cold start (mengembalikan urutan artis asli Spotify dan cover album yang eksak, bukan versi single).
   - **Layer 4:** Spotify Search (`searchTrackAlbumArt`) → terakhir stats.fm `bannerUrl`.

### B. Track Playcount (`npcount`)
1. **Primary — Last.fm `track.getInfo` (`src/sources/lastfm.ts`):**
   - Multi-key automatic failover (`LASTFM_API_KEYS`: key #1 → key #2 → dst.).
   - Key invalid/expired (`error 10/26/4` atau HTTP `401/403`) masuk cooldown 6 jam dan langsung rotasi ke key berikutnya dalam request yang sama.
   - Rate-limit (`error 29` atau HTTP `429`) masuk cooldown 2 menit dan langsung rotasi.
   - Urutan artis Spotify/Lanyard selalu diprioritaskan di atas stats.fm; pada lagu collab, jika artis #1 mengembalikan `0` play, otomatis cek kandidat artis collab lain dan ambil count tertinggi.
   - Mendukung edge-case judul bertanda `+` (`%252B`) dan fallback `autocorrect=1`.
2. **Fallback — stats.fm 5-Layer Track ID Resolution (`src/sources/statsfm.ts`):**
   - Aktif otomatis jika Last.fm tidak dikonfigurasi, semua API key mati/cooldown, atau track tidak ada di Last.fm.
   - 5 layer: direct `trackId` → in-memory `spotifyId→trackId` → DB `track_id_map` → scan `/streams/recent?limit=50` & `/top/tracks` → global search.
3. **Refresh Triggers:** ganti lagu, `Lanyard startTs` maju (on-repeat), berkala setiap 60 detik (`LS_SLOW_INTERVAL_MS`) baik saat `Now Playing` maupun `Last Played`.

### C. Artist Image Pool (`bannermini` & Top Artists)
1. **Lookup cepat non-blocking (`getCachedPoolFast`):** cek in-memory Map (TTL 5 menit) → cek DB Turso (`artist_images` & `artist_fetch_state`).
2. **Background fetch (`fetchAndStorePool`, E6 — tidak pernah memblokir Discord PATCH):**
   - Primary: Last.fm `/+images` (fail-fast `3.5s`, 0 retry, circuit breaker `15m` pada Client Challenge / HTTP 406; tanpa bypass anti-bot).
   - Parallel fallback (`2.5s`): Spotify exact Artist ID / Track ID (`getArtistImageById` / `getArtistImageByTrackId`) / exact-name match + TheAudioDB exact-name match. (Deezer dihapus permanen karena salah artis homonim.)
3. **Health Verification Two-Pass (`pickWorkingUrl`):**
   - Sebelum mengirim URL ke Discord, cek `isImageUrlHealthy` (`GET` + cancel body timeout `5.5s` untuk `wsrv.nl`/Fastly agar tidak hang pada `HEAD` cold cache, `HEAD` `4s` untuk lainnya; cache `60m` OK / `15m` 4xx / `2m` timeout sementara).
   - **Pass 1:** Utamakan URL pool asli (`wsrv.nl` persegi) — cek kandidat #1 dulu, jika gagal race hingga 4 kandidat lain secara paralel.
   - **Pass 2:** Hanya jika semua kandidat Pass 1 gagal, fallback ke URL direct persegi aman (Last.fm `770x0` → native `300×300` `avatar300s`, blokir raw fanart 16:9 AudioDB).
   - **Pass 3:** Jika pool kosong atau semua kandidat gagal → `bannermini` jatuh ke cover art **Lanyard/Spotify** (tidak pernah stats.fm).

---

## 4. Skema Database (`Turso / libSQL`, `src/db.ts`)

| Tabel | Fungsi | Catatan Penting |
|---|---|---|
| `artist_images` | Menyimpan pool URL foto per `artist_key` (lowercase normalized) | `UNIQUE(artist_key, original_url)`, menyimpan `cached_url`, `lastfm_hash`, `is_blacklisted`, `expires_at = NULL` (permanen) |
| `artist_fetch_state` | Mencatat artis dengan pool kosong/gagal | Mengatur backoff retry 10 jam (`next_retry_at`), `attempt_count`, `last_error` |
| `blacklisted_hashes` | Daftar global 32-char MD5 hash Last.fm yang diblokir | Dicek sebelum setiap insert & lookup agar foto salah tidak pernah muncul lagi |
| `track_id_map` | Pemetaan persisten `spotify_track_id → statsfm_track_id` | Membantu fallback playcount stats.fm pada lagu baru / placeholder |
| `widget_overrides` | Sinkronisasi pin manual `bannermini` antara Local Web Admin & Fly.io | 0–1 baris (`key = 'bannermini'`), dikunci ke `locked_track_key` selama lagu sama (termasuk repeat & `Last Played`) dan otomatis hapus saat ganti lagu |

---

## 5. Environment Variables & Secrets

| Variable | Wajib | Fungsi |
|---|---|---|
| `STATSFM_USERNAME` | Ya | Username stats.fm publik (6 stat lifetime + Top Artists + fallback streams) |
| `USER_ID` | Ya | Discord User ID target widget & Lanyard presence |
| `APPLICATION_ID` / `BOT_TOKEN` | Ya | Discord App #1 — Listening Stats widget |
| `TOPARTISTS_APPLICATION_ID` / `TOPARTISTS_BOT_TOKEN` | Ya | Discord App #2 — Top Artists widget |
| `TURSO_DATABASE_URL` | Opsional | Default `file:./dev.db` lokal; di Fly.io pakai `libsql://...` Turso |
| `TURSO_AUTH_TOKEN` | Opsional | Wajib untuk remote Turso `libsql://` |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | Opsional* | Sangat disarankan (exact track/artist ID, cover art fallback) |
| `SPOTIFY_REFRESH_TOKEN` | Opsional* | Didapat via `npm run spotify-auth` (`currently-playing` + `recently-played`) |
| `LAST_FM_USERNAME` | Opsional* | Username Last.fm untuk playcount real-time |
| `LASTFM_API_KEYS` | Opsional* | Daftar API key Last.fm dipisah koma (`key1,key2`) untuk failover otomatis |
| `ADMIN_HOST` / `ADMIN_PORT` / `ADMIN_TOKEN` | Opsional | Lokal saja untuk `npm run admin`; `ADMIN_TOKEN` wajib jika bind non-loopback (`0.0.0.0`) |

---

## 6. Perintah Operasional Penting

### Lokal (`E:\Bot\widgetfm`)
```powershell
npm run typecheck         # Cek tipe TypeScript tanpa emit
npm run build             # Compile src/ -> dist/
npm start                 # Jalankan worker (STOP Fly.io dulu sebelum run lokal!)
npm run seed              # Seed image_cache.json -> DB di .env (idempoten)
npm run spotify-auth      # Ambil SPOTIFY_REFRESH_TOKEN via browser OAuth
npm run admin             # Buka Local Web Admin di http://127.0.0.1:3000
npm run admin -- --host 0.0.0.0 --port 3000   # Akses LAN (wajib ADMIN_TOKEN di .env)
```

### Fly.io (`widgetfm-rizuki`)
```powershell
flyctl machine list -a widgetfm-rizuki                           # Cek status & pastikan 1 machine di iad
flyctl logs -a widgetfm-rizuki                                   # Lihat log live
flyctl logs --no-tail -a widgetfm-rizuki                         # Ambil log terbaru tanpa tail
flyctl deploy --ha=false -a widgetfm-rizuki                      # Build & deploy (wajib --ha=false!)
flyctl machine stop <machine_id> -a widgetfm-rizuki              # Pause sementara untuk maintenance
flyctl machine start <machine_id> -a widgetfm-rizuki             # Nyalakan lagi setelah maintenance
flyctl secrets list -a widgetfm-rizuki                           # Cek daftar nama secret (nilai tersembunyi)
```
