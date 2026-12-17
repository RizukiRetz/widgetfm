# 🚀 Panduan Deploy WidgetFM ke Fly.io (TypeScript + Turso)

## Prasyarat

- Akun [Fly.io](https://fly.io) (region **`iad`** — Ashburn, VA dipakai di `fly.toml` karena lebih murah, aman di bawah ambang tagihan $5, dan lebih dekat ke API Discord/Lanyard)
- Database free-tier [Turso](https://turso.tech) bernama `widgetfm` (karena disk Fly.io bersifat ephemeral tanpa volume, Turso menyimpan permanen pool gambar artis dan `track_id_map`)

---

## Langkah 1 — Buat & Seed Database Turso (`widgetfm`)

1. Login ke [app.turso.tech](https://app.turso.tech) lalu buat database baru bernama **`widgetfm`**.
2. Salin **Database URL** (`libsql://widgetfm-<org>.turso.io`) dan buat **Auth Token** (Read & Write).
3. Masukkan keduanya ke file `.env` lokal:
   ```env
   TURSO_DATABASE_URL=libsql://widgetfm-<org>.turso.io
   TURSO_AUTH_TOKEN=eyJ...
   ```
4. Seed `image_cache.json` ke Turso satu kali dari laptop (idempoten, aman dijalankan ulang):
   ```powershell
   npm install
   npm run seed
   ```

---

## Langkah 2 — Set Secrets di Fly.io

**JANGAN taruh `.env` di server / Docker image** — gunakan Fly.io secrets:

```powershell
flyctl secrets set -a widgetfm-rizuki `
  STATSFM_USERNAME="(username stats.fm kamu)" `
  USER_ID="(Discord user ID kamu)" `
  APPLICATION_ID="(Application ID widget Listening Stats)" `
  BOT_TOKEN="(Bot Token widget Listening Stats)" `
  TOPARTISTS_APPLICATION_ID="(Application ID widget Top Artists)" `
  TOPARTISTS_BOT_TOKEN="(Bot Token widget Top Artists)" `
  TURSO_DATABASE_URL="libsql://widgetfm-<org>.turso.io" `
  TURSO_AUTH_TOKEN="(Turso auth token kamu)"
```

**Secrets Spotify (opsional, sangat disarankan untuk exact artist photo & live playback):**

```powershell
# Jalankan `npm run spotify-auth` di lokal dulu untuk mendapatkan SPOTIFY_REFRESH_TOKEN
flyctl secrets set -a widgetfm-rizuki `
  SPOTIFY_CLIENT_ID="(Spotify Client ID)" `
  SPOTIFY_CLIENT_SECRET="(Spotify Client Secret)" `
  SPOTIFY_REFRESH_TOKEN="(Spotify Refresh Token)"
```

**Secrets Last.fm playcount (opsional — `npcount` real-time dengan multi-key fallback, otomatis jatuh ke stats.fm jika semua key mati):**

```powershell
flyctl secrets set -a widgetfm-rizuki `
  LAST_FM_USERNAME="(username Last.fm kamu)" `
  LASTFM_API_KEYS="(apikey_utama),(apikey_cadangan)"
```

Cek daftar nama secret yang sudah terpasang:
```powershell
flyctl secrets list -a widgetfm-rizuki
```

---

## Langkah 3 — Deploy ke Region `iad` & Hapus Machine Lama di `sin` (Jika Ada)

> ⚠️ **Matikan instance lokal (`npm start` / `npm run dev`) sebelum deploy** agar tidak terjadi double-PATCH ke Discord.

1. Cek machine yang ada saat ini:
   ```powershell
   flyctl machine list -a widgetfm-rizuki
   ```
   Jika masih ada machine lama di region `sin`, stop dulu sebelum cutover:
   ```powershell
   flyctl machine stop <id_machine_sin> -a widgetfm-rizuki
   ```
2. Deploy (`fly.toml` sudah diarahkan ke `primary_region = 'iad'`, `node:22-slim`, 256 MB RAM; `--ha=false` agar Fly.io murni membuat 1 machine saja tanpa standby machine tambahan):
   ```powershell
   flyctl deploy --ha=false -a widgetfm-rizuki
   ```
3. Pastikan tepat 1 machine aktif di `iad` dan log normal:
   ```powershell
   flyctl machine list -a widgetfm-rizuki
   flyctl logs -a widgetfm-rizuki
   ```
4. Setelah terverifikasi berjalan normal, hapus permanen machine lama di `sin` (jika tadi ada):
   ```powershell
   flyctl machine destroy <id_machine_sin> --force -a widgetfm-rizuki
   ```

---

## Perintah Berguna

| Perintah | Fungsi |
|---|---|
| `flyctl logs -a widgetfm-rizuki` | Lihat log real-time |
| `flyctl status -a widgetfm-rizuki` | Cek status app |
| `flyctl machine list -a widgetfm-rizuki` | Cek daftar machine & region |
| `flyctl secrets list -a widgetfm-rizuki` | Lihat nama secrets (nilai tersembunyi) |
| `flyctl scale count 0 -a widgetfm-rizuki` | Stop server (sebelum run lokal) |
| `flyctl scale count 1 --region iad -a widgetfm-rizuki` | Pastikan 1 machine berjalan di `iad` |
| `flyctl deploy --ha=false -a widgetfm-rizuki` | Re-deploy setelah ada perubahan kode (murni 1 machine) |
