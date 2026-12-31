# WidgetFM — Log Pekerjaan yang Sudah Dikerjakan (`docs/CHANGELOG_WORK.md`)

Ringkasan kronologis seluruh pekerjaan dari migrasi stats.fm hingga sistem produksi TypeScript + Turso + Fly.io + Web Admin + Last.fm Failover.

---

## Fase 0 — Migrasi Python Awal (Branch `master`)

| Commit | Pekerjaan |
|---|---|
| `6bd8eea` | Migrasi sumber data utama Python bot dari Last.fm REST API ke **stats.fm API v2** (`statsfmfetch.py`) + fallback `bannermini` ke cover art Lanyard/Spotify (bukan stats.fm). |
| `fe7f459` | Fix retry pada Discord PATCH yang gagal + 5-layer `spotifyTrackId` matching (mengatasi lagu baru dengan placeholder `"Track 2"` / `"Unknown"` / `"1st Play"`). |
| `09a4fa2` | Update arsip `image_cache.json` sebelum migrasi TypeScript. |

---

## Fase 1 — Migrasi Lengkap ke TypeScript v2 (Branch `typescript`)

| Commit | Step / Fokus | Ringkasan |
|---|---|---|
| `a454321` | **Step 1 — Scaffold, DB & Seeder** | Membuat `package.json`, `tsconfig.json`, `.env.example`, `src/config.ts`, `src/db.ts` (`@libsql/client`), dan `scripts/seed-images.ts`. Schema 4 tabel (`artist_images`, `artist_fetch_state`, `blacklisted_hashes`, `track_id_map`). Seeder idempoten dengan penggabungan casing otomatis (946 raw keys → 925 unique `artist_key`, 21 grup casing digabung, 9.914 URL aktif, 308 pool kosong). |
| `042118c` | **Step 2 — Data Sources** | Porting penuh `src/http.ts`, `src/sources/statsfm.ts`, `src/sources/lanyard.ts`, `src/sources/spotify.ts`, dan `scripts/spotify-auth.ts`. Terverifikasi live pada ketiga API. |
| `1258835` | **Step 3 — DB-Backed ImagePool** | Implementasi `src/imagePool.ts`: DB + 5m in-memory Map cache, `normalizeArtistKey`, in-flight dedup, collab splitter, Last.fm `/+images` fail-fast (`3.5s`, 0 retry, `15m` circuit breaker on Challenge/406), parallel fallback (`2.5s`), pool sukses permanen (`TTL=0`), pool kosong retry 10 jam. Fix bug regex `AVATAR170_SRC_RE`. |
| `863baea` | **Step 4 — Discord PATCHer & Loops** | Implementasi `src/npcount.ts`, `src/discord.ts` (`DiscordWidgetPatcher`: serialized, E2 coalescing, E3 monotonic seq, E4 429 cooldown, E7 full-field diff), `src/loops/listeningStats.ts`, `src/loops/topArtists.ts`, dan `src/index.ts`. Lolos automated suite E2/E3/E4/E7. |

---

## Fase 2 — Perbaikan dari Live Testing Lokal (Branch `typescript`)

| Commit | Ringkasan |
|---|---|
| `8dd9f42` | **Anti-Homonym Artist Photo Fix:** Menghapus Deezer fallback (salah artis pada nama homonim seperti `morgen`), menambahkan resolusi eksak Spotify `getArtistImageById` & `getArtistImageByTrackId`, serta memaksa strict exact name match pada fallback search Spotify & AudioDB. |
| `6d3246b` | **On-Repeat Playcount Fix:** Menambahkan deteksi perubahan Lanyard `timestamps.start` + periodic `forceRefresh` tiap 60 detik agar `npcount` naik saat lagu diputar on-repeat. |
| `86da605` | **Last Played Playcount Refresh:** Menghapus pembatasan refresh hanya saat `Now Playing`, sehingga saat `Last Played` pun `npcount` ikut mengejar bila scrobble masuk belakangan. |

---

## Fase 3 — Deploy Produksi Fly.io + Turso Cloud (Branch `typescript`)

| Commit / Aksi | Ringkasan |
|---|---|
| `ebd7075` | **Step 6 — Docker, Fly.io & Docs:** Memperbarui `Dockerfile` (`node:22-slim`, 105 MB), `.dockerignore`, `fly.toml` (`primary_region = 'iad'`, `256mb`, `cpus = 1`), `run.bat`, `README.md`, `deploy_flyioEN.md`, dan `deploy_flyioID.md`. |
| **Turso Setup** | Database cloud Turso `widgetfm` dibuat & di-seed (`10.222` baris: `9.914` gambar + `308` fetch_state). Secrets Turso dipasang di Fly.io. |
| **Fly.io Cutover & Cleanup** | Deploy ke Fly.io region `iad` berhasil & live. Machine standby tambahan (`82d426db7965d8`) dihapus permanen sehingga tersisa murni **1 machine** (`83ddde7c4442d8`, `iad`, `256MB`). |

---

## Fase 4 — Local Web Admin (Step 7 Opsi A) + Modal wsrv.nl (Branch `typescript`)

| Commit | Ringkasan |
|---|---|
| `955b86b` | **Step 7 — Local Web Admin (`admin/server.ts`, `admin/index.html`, `npm run admin`):** Server lokal zero-dependency (default `127.0.0.1:3000`, wajib `ADMIN_TOKEN` untuk LAN `0.0.0.0`), filter `All / Empty / Direct LFM / Blacklist`, blacklist by MD5 hash, unblacklist, edit URL, convert direct → `wsrv.nl`, check dead 404, re-fetch pool, tambah artis manual. Sinkron langsung ke Turso (aktif di Fly.io ≤ 5 menit). |
| `5d88752` | Mengganti seluruh `window.prompt()` native browser dengan custom dark modal untuk **Edit URL** (textarea multiline + live preview) dan **Add Artist Manually**. |
| `c06f2d9` | Menambahkan panel builder **wsrv.nl** interaktif lengkap (berdasarkan `wsrv.nl/docs/`) di modal **Edit URL** maupun **Add Manual**: ukuran preset & custom `W×H`, `we`, `fit` (`cover/contain/inside/outside/fill` + `cbg`), crop/alignment `a` (`attention`, `entropy`, 9 posisi, `focal` + slider `fpx`/`fpy`), `output`, `q`, plus `ro/flip/flop/filt/con/sat/blur/sharp/trim`. Semua perubahan hanya mengubah preview sampai tombol **Save** ditekan. |

---

## Fase 5 — Last.fm Multi-Key Playcount & Stabilitas Produksi (Branch `typescript`)

| Commit | Ringkasan |
|---|---|
| `d8c8759` | **Last.fm Multi-Key Failover (`src/sources/lastfm.ts`):** Memprioritaskan Last.fm `track.getInfo` (`userplaycount`) untuk `npcount` real-time (mengatasi delay & bug mapping lagu di stats.fm seperti *Lizzy McAlpine — Mason's song* yang nyasar ke *Better Than This*). Mendukung failover otomatis multi-key (`LASTFM_API_KEYS` 2 key aktif di Fly.io) + fallback otomatis ke stats.fm jika semua key mati. |
| `8d798ec` | **3 Fix Produksi Live (kasus `Picture — dee holt, Chris James`):**<br>1. **`pickWorkingUrl()`** di `imagePool.ts` (+ `listeningStats.ts` & `topArtists.ts`): verifikasi `200 image/*` sebelum kirim ke Discord; otomatis unwrap `wsrv.nl` yang 404 (akibat Fastly 503) ke URL direct aslinya, atau fallback ke cover art Lanyard/Spotify.<br>2. **Collab Last.fm Playcount Fix:** Prioritas artis utama Spotify/Lanyard (tidak tertimpa urutan terbalik stats.fm) + pengecekan multi-artis collab jika count artis #1 adalah `0` (memperbaiki `1st Play` → `97 Plays`).<br>3. **Last Played Stability:** Mempertahankan `lastLiveTrack` saat transisi `Now Playing → Last Played` + menambahkan Spotify `getTrackById()` (`GET /v1/tracks/{id}`) untuk cold start agar artwork & urutan artis tidak pernah berubah ke versi single. |
| `952a395` | **Fix `bannermini` Terpotong / Raw `770x0` Unwrap (`src/imagePool.ts`):**<br>1. **`isImageUrlHealthy()`:** Beralih ke `GET` (+ cancel body) untuk `wsrv.nl` & Last.fm Fastly dengan timeout `5.5s` (`4s` direct) dan TTL timeout sementara `2m` (mencegah false-negative pada cold-cache `cf=MISS` & `HEAD` hang).<br>2. **Two-Pass `pickWorkingUrl()`:** Pass 1 selalu utamakan URL pool asli (`wsrv.nl` persegi) — fast-path kandidat #1 lalu race paralel hingga 4 kandidat lain sebelum masuk Pass 2.<br>3. **Square-Safe `unwrapWsrvDirectUrl()`:** Konversi Last.fm `770x0`/`ar0` (termasuk host `lastfm-img`) ke native `300×300` square `https://lastfm.freetls.fastly.net/i/u/avatar300s/<hash>` dan memblokir unwrap mentah fanart 16:9 AudioDB agar tidak pernah mengirim gambar horizontal ke `bannermini`. |
| `12d70fc` | **Fix `Last Played` Mundur ke Lagu Sebelumnya Saat Pause Panjang (`src/sources/statsfm.ts`, `src/sources/spotify.ts`, `src/loops/listeningStats.ts`):**<br>1. **`getRecentStream()`** kini mengembalikan `source` (`"current"` \| `"recent"`) dan `endTimeMs` dari `stats.fm /streams/recent`.<br>2. **Timestamp-Aware Retention (`shouldRetainLastLiveTrack`):** Saat lagu di-pause sebelum selesai (mis. `3:41/3:43`) lalu `/streams/current` expired (~10m) dan jatuh ke `/streams/recent` yang `endTimeMs`-nya lebih tua daripada `lastLiveTrack.seenAtMs`, widget tetap mempertahankan lagu paused/live terakhir dan baru melepasnya ketika ada stream lebih baru (`artKey` ikut menyertakan `endTimeMs`).<br>3. **Cold-Start Paused Detection (`shouldUsePausedSpotifyTrack`):** `getCurrentlyPlaying()` kini menyertakan `progressMs` & `timestampMs`; pada cold start, lagu yang sedang di-pause di Spotify (`progressMs >= 30s`) tidak kalah oleh history selesai yang lebih tua. |
| `fd6aaa1` | **Web Admin Auto-Unwrap Proxy CDN & `wsrv.nl` Error Diagnostics (`admin/index.html`, `admin/server.ts`):** Otomatis meng-unwrap URL proxy CDN yang diblokir `wsrv.nl` (WordPress Jetpack Photon `i0..i3.wp.com`, Next.js `/_next/image`, Cloudflare `/cdn-cgi/image`, Substack CDN) ke URL origin sebelum dibungkus `wsrv.nl`, plus menampilkan alasan error JSON asli dari `wsrv.nl` langsung di live preview modal `Add Manual` dan `Edit URL`. |

---

## Fase 6 — Cutover Permanen ke Branch Utama (`master`) & Arsip `legacy-python`

| Commit / Aksi | Ringkasan |
|---|---|
| **Branch `legacy-python`** | Mengarsipkan snapshot terakhir Python v1 (`master` lama di commit `09a4fa2`) ke branch `origin/legacy-python`. |
| `b79ca87` | Menghapus 8 file Python legacy (`*.py`, `requirements.txt`) dari tree TypeScript v2 agar branch utama bersih. |
| **Cutover `master`** | Memperbarui `README.md`, `deploy_flyio*.md`, `AGENTS.md`, dan `docs/*` untuk mencerminkan WidgetFM v2 TypeScript sebagai versi utama, merge `typescript` → `master` (fast-forward), push `origin/master`, dan menghapus branch `typescript` (lokal & remote). |
| `0540dfa` | **Manual `bannermini` Patch dari Local Web Admin (`src/db.ts`, `src/loops/listeningStats.ts`, `admin/server.ts`, `admin/index.html`):**<br>1. Menambahkan tabel `widget_overrides` (otomatis dibuat via `initDb()`) + helper atomic (`updated_at` guard) untuk sinkronisasi tanpa double-PATCH antara Local Web Admin ↔ Turso ↔ Fly.io.<br>2. Worker `listeningStats` kini bangun cepat tiap `5s` saat ada perubahan override, mengunci foto manual pada lagu aktif (`buildTrackLockKey`, bertahan saat on-repeat, `Last Played`, maupun restart Fly.io), dan otomatis melepas/menghapus override ketika lagu berganti.<br>3. Web Admin dilengkapi endpoint `/api/bannermini/status|patch|clear`, tombol `Patch Mini` di tiap kartu foto + `Save & Patch Mini` di modal Edit URL, serta banner status live (`Pending` → `✓ Live on Discord`) + tombol `Clear Pin`. |
