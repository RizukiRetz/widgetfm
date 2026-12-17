# 🚀 WidgetFM — Fly.io Deployment Guide (TypeScript + Turso)

## Prerequisites

- A [Fly.io](https://fly.io) account (region **`iad`** — Ashburn, VA is used in `fly.toml` for lower cost and closer proximity to Discord/Lanyard APIs)
- A [Turso](https://turso.tech) free-tier database named `widgetfm` (since Fly.io machines have ephemeral disks without volumes, Turso persists your artist image pools and `track_id_map`)

---

## Step 1 — Create & Seed the Turso Database (`widgetfm`)

1. Sign in to [app.turso.tech](https://app.turso.tech) and create a new database named **`widgetfm`**.
2. Copy the **Database URL** (`libsql://widgetfm-<org>.turso.io`) and generate a **Read & Write Auth Token**.
3. Put both into your local `.env`:
   ```env
   TURSO_DATABASE_URL=libsql://widgetfm-<org>.turso.io
   TURSO_AUTH_TOKEN=eyJ...
   ```
4. Seed `image_cache.json` into Turso once from your laptop (idempotent):
   ```powershell
   npm install
   npm run seed
   ```

---

## Step 2 — Set Fly.io Secrets

**Never commit `.env` or bundle it into the Docker image.** Configure all secrets via `flyctl`:

```powershell
flyctl secrets set -a widgetfm-rizuki `
  STATSFM_USERNAME="your_statsfm_username" `
  USER_ID="your_discord_user_id" `
  APPLICATION_ID="ls_application_id" `
  BOT_TOKEN="ls_bot_token" `
  TOPARTISTS_APPLICATION_ID="ta_application_id" `
  TOPARTISTS_BOT_TOKEN="ta_bot_token" `
  TURSO_DATABASE_URL="libsql://widgetfm-<org>.turso.io" `
  TURSO_AUTH_TOKEN="your_turso_auth_token"
```

**Optional Spotify secrets** (recommended for exact artist photo fallback & live playback verification):

```powershell
# Run `npm run spotify-auth` locally first to obtain SPOTIFY_REFRESH_TOKEN
flyctl secrets set -a widgetfm-rizuki `
  SPOTIFY_CLIENT_ID="your_spotify_client_id" `
  SPOTIFY_CLIENT_SECRET="your_spotify_client_secret" `
  SPOTIFY_REFRESH_TOKEN="your_spotify_refresh_token"
```

**Optional Last.fm playcount secrets** (real-time track `npcount` with multi-key failover, falls back to stats.fm if all keys expire):

```powershell
flyctl secrets set -a widgetfm-rizuki `
  LAST_FM_USERNAME="your_lastfm_username" `
  LASTFM_API_KEYS="primary_api_key,fallback_api_key"
```

Verify set secret names (values remain hidden):
```powershell
flyctl secrets list -a widgetfm-rizuki
```

---

## Step 3 — Deploy to Region `iad` & Clean Up Any Old `sin` Machine

> ⚠️ **Stop your local instance (`npm start` / `npm run dev`) before deploying** so two instances never PATCH Discord simultaneously.

1. Check existing machines:
   ```powershell
   flyctl machine list -a widgetfm-rizuki
   ```
   If an old machine still exists in `sin`, stop it first before cutover:
   ```powershell
   flyctl machine stop <old_sin_machine_id> -a widgetfm-rizuki
   ```
2. Deploy (`fly.toml` uses `primary_region = 'iad'`, `node:22-slim`, 256 MB RAM; `--ha=false` ensures Fly.io creates strictly 1 machine without an extra standby machine):
   ```powershell
   flyctl deploy --ha=false -a widgetfm-rizuki
   ```
3. Verify the new machine is running in `iad` and logs look healthy:
   ```powershell
   flyctl machine list -a widgetfm-rizuki
   flyctl logs -a widgetfm-rizuki
   ```
4. Once verified normal, permanently destroy any old `sin` machine:
   ```powershell
   flyctl machine destroy <old_sin_machine_id> --force -a widgetfm-rizuki
   ```

---

## Useful Commands

| Command | Description |
|---|---|
| `flyctl logs -a widgetfm-rizuki` | Tail live logs |
| `flyctl status -a widgetfm-rizuki` | Check app status |
| `flyctl machine list -a widgetfm-rizuki` | List machines & regions |
| `flyctl secrets list -a widgetfm-rizuki` | List secret names |
| `flyctl scale count 0 -a widgetfm-rizuki` | Stop server (e.g. before running locally) |
| `flyctl scale count 1 --region iad -a widgetfm-rizuki` | Ensure 1 machine runs in `iad` |
| `flyctl deploy --ha=false -a widgetfm-rizuki` | Re-deploy after code changes (strictly 1 machine) |
