# WidgetFM

Real-time **Discord Custom Profile Widget** worker built with **Node.js 22+ & TypeScript** (zero `discord.js`, zero Pillow) — displaying your **stats.fm** listening stats, **Now Playing / Last Played** track with live **Last.fm / stats.fm** playcount, album art from **Lanyard & Spotify**, curated artist photos via **Turso / libSQL**, and a **Local Web Admin** UI.

![Node.js](https://img.shields.io/badge/node-22%2B-green)
![TypeScript](https://img.shields.io/badge/typescript-strict-blue)
![Turso](https://img.shields.io/badge/database-Turso%20%2F%20libSQL-teal)
![License](https://img.shields.io/badge/license-GPL--3.0-green)

> [!WARNING]
> **Discord Custom Widgets Experiment Ended:**
> Discord has officially discontinued the Custom Widgets experiment. It is **no longer possible for new users to create or configure new custom widgets**.
>
> **For Existing Users:** If you have already created and configured your custom widgets prior to the deprecation, they **continue to work normally** and will still receive real-time updates from this bot.

---

## Showcase

![Listening Stats Mini Profile](showcase/minigif.gif)

![Now Playing Widget](showcase/npgif.gif)

![Top Artists Widget](showcase/retztawidgetshowcase.gif)

---

## Features

- **Listening Stats widget** — `Now Playing` / `Last Played` track, scrobble count, real-time play count subtitle (`npcount`), album artwork (`bannerwidgettop`), dynamic artist photo (`bannermini`), and six fully configurable stat slots (`lsstat1..6`, `lslabel1..6`) plus mini stat (`lsmini`).
- **Smart `Last Played` & paused-track retention** — Retains exact live Lanyard/Spotify artwork and artist order on pause/stop, ignores older completed `stats.fm /streams/recent` tracks when `/streams/current` expires during a long pause (e.g. paused at `3:41/3:43`), and detects paused Spotify tracks on cold start (`>= 30s` progress).
- **Real-time track play count (`npcount`)** — Primary **Last.fm `track.getInfo`** with multi-key automatic failover (`LASTFM_API_KEYS`) and collab artist handling (prioritizing Spotify/Lanyard artist order), automatically falling back to **stats.fm** 5-layer Spotify Track ID resolution. Refreshes on track change, on-repeat (`Lanyard timestamps.start`), and every 60 seconds during both `Now Playing` and `Last Played`.
- **Top Artists widget** — Your top 5 artists across three time ranges (**All Time → 6 Months → 30 Days**), rotating automatically every 25 seconds independently from the Listening Stats loop.
- **Album art & metadata priority chain** — Lanyard (Discord Rich Presence, 640×640) → Spotify OAuth (`currently-playing` / `recently-played` / `GET /v1/tracks/{id}` / search) → stats.fm API v2.
- **Dynamic artist images & two-pass health verification** — Last.fm photo gallery (fail-fast `3.5s`, `15m` circuit breaker on challenge/406) → parallel fallback to exact Spotify Artist/Track ID + TheAudioDB exact match (no homonym mismatches). Two-pass `pickWorkingUrl` verifies `200 image/*` (warming `wsrv.nl` via `GET`) before sending to Discord, falls back to native `300×300` square Last.fm `avatar300s` if all `wsrv.nl` candidates fail, and uses Lanyard/Spotify song cover art when an artist has no photos.
- **Turso / libSQL image database** — Artist pools, `track_id_map`, and global 32-char MD5 hash blacklists persist in Turso (`@libsql/client`), with zero-config `file:./dev.db` locally. Successful pools never expire (`IMAGE_CACHE_TTL_DAYS = 0`), empty pools retry every 10 hours, and a 5-minute in-memory TTL picks up Web Admin edits live without restarting.
- **Local Web Admin (`npm run admin`)** — Zero-dependency local dark UI synced directly to your DB/Turso: manual **`Patch Mini`** pin (pushes a chosen artist photo to Discord `bannermini` via the Fly.io worker within ~5s, locked on repeat and `Last Played` until the song changes), interactive `wsrv.nl` resize/crop builder with live preview in both **Edit URL** and **Add Manual** modals, automatic proxy CDN unwrap (`i0..i3.wp.com`, `/_next/image`, `/cdn-cgi/image`, Substack), inline `wsrv.nl` error diagnostics, MD5 hash blacklisting, 404 checker, and on-demand pool re-fetch.
- **Lightweight raw REST PATCHer & 24/7 hosting** — Uses native Node.js 22 `fetch` (zero `discord.js`, zero Pillow) with per-widget serialization, trailing-edge coalescing, full-field fingerprint diffing, and `Retry-After + 0.5s` 429 cooldown. Ships with a ~105 MB `node:22-slim` `Dockerfile` and Fly.io guide (`iad`, 1 machine `256 MB`).

---

## Prerequisites

- Node.js 22 or later (download from [nodejs.org](https://nodejs.org/))
- Git (download from [git-scm.com](https://git-scm.com/downloads))
- A [stats.fm](https://stats.fm) account with public stats/streams (no API key required)
- Two Discord Applications (one per widget)
- *(Optional)* A [Turso](https://turso.tech) free-tier database for 24/7 cloud deployment (local dev uses `file:./dev.db` automatically)
- *(Optional)* A [Spotify](https://developer.spotify.com/dashboard) app — for live/paused playback verification, exact artist photo fallback, and album art fallback
- *(Optional)* A [Last.fm](https://www.last.fm/api/account/create) account & API key(s) — for instant real-time track playcount (`npcount`) with multi-key failover (automatically falls back to stats.fm if omitted)
- *(Optional)* A [Fly.io](https://fly.io) account for 24/7 hosting

---

## References

This project patches Discord's widget API. If you are setting up the widget config for the first time, these guides explain the full process:

- 📖 [How to Make Discord Widgets — Chloe Cinders](https://chloecinders.com/blog/discord-widgets)
- 🎥 [Video Tutorial — YouTube](https://youtu.be/gYv7D83u7yQ)

---

## Lanyard Setup

This script uses [Lanyard](https://github.com/phineas/lanyard) as the primary album art source (reads your Spotify rich presence from Discord).

**You must join the Lanyard Discord server** to enable monitoring for your account:
👉 [discord.gg/UrXF2cfJ7F](https://discord.com/invite/UrXF2cfJ7F)

> Alternatively, you can self-host your own Lanyard instance — see [github.com/phineas/lanyard](https://github.com/phineas/lanyard) for instructions.

If your account is not monitored by Lanyard, the script automatically falls back to Spotify → stats.fm for album art. Everything else still works normally.

---

## Get Started

Open a terminal (PowerShell on Windows, Terminal on macOS/Linux) and run:

```bash
# 1. Clone the repository
git clone https://github.com/RizukiRetz/widgetfm.git

# 2. Enter the project folder
cd widgetfm

# 3. Install dependencies & compile TypeScript
npm install
npm run build

# 4. Create your config file
cp .env.example .env    # Windows: copy .env.example .env

# 5. Seed artist images into local SQLite (or Turso if TURSO_DATABASE_URL is set)
npm run seed
```

After filling in `.env`, run the worker:

```bash
npm start
```

On Windows you can also double-click `run.bat`.

### Available NPM Scripts

| Script | Description |
|---|---|
| `npm run typecheck` | Type-check TypeScript (`tsc --noEmit`) |
| `npm run build` | Compile `src/` → `dist/` |
| `npm start` | Run the compiled production worker (`node dist/index.js`) |
| `npm run dev` | Run directly from TypeScript source via `tsx` |
| `npm run seed` | Idempotently seed `image_cache.json` into SQLite/Turso |
| `npm run spotify-auth` | One-time OAuth flow to obtain `SPOTIFY_REFRESH_TOKEN` |
| `npm run admin` | Launch Local Web Admin UI (`http://127.0.0.1:3000`) |

---

## Discord Application Setup

> [!CAUTION]
> **Notice for New Users:**
> Discord has ended the custom widgets experiment. It is no longer possible to create new custom widgets or unlock the widget editor for new applications.
>
> This setup section is preserved for **existing users** who already created and configured their widgets before the experiment ended.

You need **two separate Discord Applications** — one for each widget.

### Step 1 — Enable the Widget Editor

The widget editor in the Discord Developer Portal is behind an experiment flag. You need to unlock it manually once.

1. Go to the [Discord Developer Portal](https://discord.com/developers/home) in your **browser**.
2. Press `Ctrl + Shift + I` (or `Cmd + Option + I` on macOS) to open Developer Tools.
3. Go to the **Console** tab, paste the code below, and press Enter:

```js
let _mods = webpackChunkdiscord_developers.push([[Symbol()],{},r=>r.c]);
webpackChunkdiscord_developers.pop();
let findByProps = (...props) => {
  for (let m of Object.values(_mods)) {
    try {
      if (!m.exports || m.exports === window) continue;
      if (props.every((x) => m.exports?.[x])) return m.exports;
      for (let ex in m.exports) {
        if (props.every((x) => m.exports?.[ex]?.[x]) && m.exports[ex][Symbol.toStringTag] !== 'IntlMessagesProxy') return m.exports[ex];
      }
    } catch {}
  }
}
findByProps("getAll").getAll().find(e=>e.getName() === "ApexExperimentStore").createOverride("2026-03-widget-config-editor", 1)
```

> ⚠️ Re-run this code every time you refresh or return to the Developer Portal page.

### Step 2 — Create the Applications

1. In the Developer Portal, go to **Applications** → **New Application**.
2. Name it (e.g. `Listening Stats`) → **Create**.
3. Go to **Bot** → **Add Bot** → confirm.
4. Copy the **Application ID** (from *General Information*) and **Bot Token** (from *Bot*).
5. Repeat for the second application (e.g. `Top Artists`).

### Step 3 — Configure the Widget Fields

In each Discord Application, go to **Games → Widget → Create Widget**.

Then go to the **Content** tab and add each field. Set **Value Type** to **User Data** and the **Data Field** to the exact name listed in the tables below.

> ⚠️ **Field names are case-sensitive and must match exactly.**

---

#### Listening Stats widget (Application #1)

**Widget Top** — Image + Title + Subtitle 1 + Subtitle 2 + Subtitle 3

| Field name | Type | Maps to |
|---|---|---|
| `bannerwidgettop` | **Image** | Album artwork (updates every track). Set a fallback image. |
| `nowplaying` | Text / Title | `"Now Playing"` or `"Last Played"` |
| `nptrack` | Text / Subtitle 1 | Track name |
| `npartist` | Text / Subtitle 2 | Artist name |
| `npcount` | Text / Subtitle 3 | Play count + album (e.g. `3 Plays • Music, Fashion, Film`) |

**Widget Bottom** — Stats Grid layout (6 stats, each with Value + Label)

| Field name | Type | Notes |
|---|---|---|
| `lsstat1` | Text / Stat Value | Stat slot 1 value — configurable in `src/config.ts` |
| `lsstat2` | Text / Stat Value | Stat slot 2 value |
| `lsstat3` | Text / Stat Value | Stat slot 3 value |
| `lsstat4` | Text / Stat Value | Stat slot 4 value |
| `lsstat5` | Text / Stat Value | Stat slot 5 value |
| `lsstat6` | Text / Stat Value | Stat slot 6 value |
| `lslabel1` | Text / Stat Label | Stat slot 1 label (auto-generated by script) |
| `lslabel2` | Text / Stat Label | Stat slot 2 label |
| `lslabel3` | Text / Stat Label | Stat slot 3 label |
| `lslabel4` | Text / Stat Label | Stat slot 4 label |
| `lslabel5` | Text / Stat Label | Stat slot 5 label |
| `lslabel6` | Text / Stat Label | Stat slot 6 label |

**Mini Profile** — combined value + label

| Field name | Type | Notes |
|---|---|---|
| `lsmini` | Text | Single combined string (e.g. `28,745 Total Songs`). Label toggle: **off** in Discord editor. |
| `bannermini` | **Image** | Artist photo (updates per artist or track). Set a fallback image. |

> ⚠️ **Set a default fallback image** for `bannerwidgettop` and `bannermini`. This shows before the first update or when no artwork is available.

---

#### Top Artists widget (Application #2)

**Widget Top** — Image + Title + Subtitle 1 + Subtitle 2 + Subtitle 3

| Field name | Type | Example value |
|---|---|---|
| `1artistimg` | **Image** | #1 artist photo |
| `1artisttitle` | Text / Title | `#1 Holly Humberstone (All Time)` |
| `1minutesplayed` | Text / Subtitle 1 | `1,234 Minutes Listened` |
| `1genre` | Text / Subtitle 2 | `Indie Pop, Singer-Songwriter` |
| `tasubtitle3` | Text / Subtitle 3 | `stats.fm/YourUsername` (auto-generated, see below) |

**Widget Bottom** — Collection layout (artists #2–#5)

| Field name | Type | Example value |
|---|---|---|
| `2artistimg` | **Image** | #2 artist photo |
| `2artisttitle` | Text | `#2 Olivia Rodrigo` |
| `2minutesplayed` | Text | `987 Minutes Listened` |
| `3artistimg` | **Image** | #3 artist photo |
| `3artisttitle` | Text | `#3 Gracie Abrams` |
| `3minutesplayed` | Text | `654 Minutes Listened` |
| `4artistimg` | **Image** | #4 artist photo |
| `4artisttitle` | Text | `#4 Clairo` |
| `4minutesplayed` | Text | `321 Minutes Listened` |
| `5artistimg` | **Image** | #5 artist photo |
| `5artisttitle` | Text | `#5 Phoebe Bridgers` |
| `5minutesplayed` | Text | `100 Minutes Listened` |

> ⚠️ **Set a default fallback image** for all five `{n}artistimg` fields.

> ℹ️ **`tasubtitle3` (Subtitle 3 of Widget Top)** — By default, the script auto-generates `stats.fm/{STATSFM_USERNAME}` from your `.env`. To display a different link or text, set `TA_SUBTITLE3 = "your text here"` in `src/config.ts`.
> In the Discord widget editor, set this field's **Value Type** to **User Data**, **Data Field**: `tasubtitle3`.

### Step 4 — Apply the Application Identity

Follow the [Chloe Cinders guide](https://chloecinders.com/blog/discord-widgets) under **"Applying an Application Identity"** using the [Widget Identity Creator](https://github.com/chloecinders/widget-identity-creator/releases) tool. This step links the widget config to your Discord profile.

### Step 5 — Add the Widget to Your Profile

Follow the guide under **"Adding the Widget to your Profile"** to pin both widgets to your Discord profile using the browser console snippet.

---

## Configuration

Copy `.env.example` to `.env` and fill in your credentials:

| Variable | Required | Where to find it |
|---|---|---|
| `STATSFM_USERNAME` | ✅ | Your [stats.fm](https://stats.fm) username (ensure stats & streams are public) |
| `USER_ID` | ✅ | Discord → Settings → Advanced → Developer Mode → right-click your profile |
| `APPLICATION_ID` | ✅ | Discord Developer Portal → Application #1 → General Information |
| `BOT_TOKEN` | ✅ | Discord Developer Portal → Application #1 → Bot → Reset Token |
| `TOPARTISTS_APPLICATION_ID` | ✅ | Discord Developer Portal → Application #2 → General Information |
| `TOPARTISTS_BOT_TOKEN` | ✅ | Discord Developer Portal → Application #2 → Bot → Reset Token |
| `TURSO_DATABASE_URL` | ⚪ Optional | Defaults to `file:./dev.db` locally; set `libsql://...` for Turso cloud on Fly.io |
| `TURSO_AUTH_TOKEN` | ⚪ Optional | Required only when using a remote `libsql://` Turso database |
| `SPOTIFY_CLIENT_ID` | ⚪ Optional | [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) — currently-playing / art fallback |
| `SPOTIFY_CLIENT_SECRET` | ⚪ Optional | Same app as above |
| `SPOTIFY_REFRESH_TOKEN` | ⚪ Optional | Run `npm run spotify-auth` once after setting the two above |
| `LAST_FM_USERNAME` | ⚪ Optional | Your Last.fm username — enables real-time Last.fm track playcount (`npcount`) with automatic fallback to stats.fm |
| `LASTFM_API_KEYS` | ⚪ Optional | Comma-separated Last.fm API keys (`key1,key2`) for automatic failover if key #1 expires or hits rate limit (`API_KEY` / `API_KEY_2` also supported) |
| `ADMIN_TOKEN` | ⚪ Optional | Required **only** if running `npm run admin` bound to LAN (`--host 0.0.0.0`) |

Additional settings (intervals, stat slot types, rotation, `TA_SUBTITLE3`, image pool size, fail-fast timeouts, initial blacklisted hashes) can be tuned in [`src/config.ts`](src/config.ts).

---

## Spotify Setup (Optional)

Spotify is used for live playback verification, exact artist photo fallback, and album art.

1. Create a Spotify app at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard)
2. Add `http://127.0.0.1:8888/callback` as a Redirect URI in the app settings
3. Copy `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` to `.env`
4. Run `npm run spotify-auth` once — it opens a browser and saves your refresh token automatically

---

## Fly.io Deployment (24/7 hosting)

See [`deploy_flyioEN.md`](deploy_flyioEN.md) (or [`deploy_flyioID.md`](deploy_flyioID.md)) for the full step-by-step guide.

---

## Artist Image Database (Turso / libSQL)

Artist image pools are stored in SQLite/Turso (`artist_images`, `artist_fetch_state`, `blacklisted_hashes`, and `track_id_map`):

- `image_cache.json` is kept in the repository as an initial seed archive (`npm run seed` is idempotent and automatically merges casing duplicates like `Almost Monday` / `almost monday`).
- Successful pools are permanent (`expires_at = NULL`). Empty/failed pools retry automatically every **10 hours**.
- Blacklisted MD5 hashes live in the `blacklisted_hashes` table (seeded from `INITIAL_BLACKLISTED_HASHES` in [`src/config.ts`](src/config.ts)) and are checked before every insert and lookup.

---

## Local Web Admin (`npm run admin`)

Manage artist image pools directly from your browser without touching the Fly.io worker:

```bash
# Default: localhost only (http://127.0.0.1:3000) — no token needed
npm run admin

# Optional: access from phone/tablet on your local Wi-Fi (requires ADMIN_TOKEN in .env)
npm run admin -- --host 0.0.0.0 --port 3000
```

- Connects directly to the database configured in `.env` (`file:./dev.db` or your Turso cloud DB). Any changes written to Turso are picked up automatically by the Fly.io worker within **≤ 5 minutes** (no restart or redeploy needed).
- Features:
  - Search & filter artists (`All`, `Empty`, `Direct LFM`, `Blacklist`), view thumbnails, check dead 404 URLs, and re-fetch pools on demand.
  - **Edit URL** and **Add Artist / Image(s)** modals with a full interactive **wsrv.nl** builder (size presets & custom `W×H`, `fit`, `a` smart crop & focal `fpx`/`fpy` sliders, `cbg`, `output`, `q`, rotate/flip/filters) and non-destructive live preview.
  - **Automatic proxy CDN unwrap** for domains blocked by `wsrv.nl` policy (WordPress Jetpack Photon `i0..i3.wp.com`, Next.js `/_next/image`, Cloudflare `/cdn-cgi/image`, Substack CDN) plus inline `wsrv.nl` error diagnostics when a preview fails.
  - **Manual `Patch Mini` pin:** Click **Patch Mini** on any artist photo (or **Save & Patch Mini** inside the Edit URL modal) to push that exact image to Discord `bannermini` within ~5 seconds via the Fly.io worker (`widget_overrides` table in Turso). The pinned photo stays active while the same song plays on repeat or remains in `Last Played`, and automatically expires when the song changes (or when you click **Clear Pin**).
  - Blacklist bad Last.fm photos globally by 32-char MD5 hash (so re-scraping never re-adds them), restore blacklisted entries, or convert direct Last.fm URLs to `wsrv.nl`.
- **Security:** `admin/` is excluded from the Docker image and refuses to bind to any non-loopback host (`0.0.0.0` / LAN IP) unless `ADMIN_TOKEN` is set in `.env`.

---

## Project Documentation & Legacy Archive

- Architecture & data-flow reference: [`docs/PROJECT.md`](docs/PROJECT.md)
- Detailed engineering changelog: [`docs/CHANGELOG_WORK.md`](docs/CHANGELOG_WORK.md)
- **Legacy Python v1:** The original Python implementation (`upstats.py`, `imgfixer.py`, etc.) is archived in the [`legacy-python`](https://github.com/RizukiRetz/widgetfm/tree/legacy-python) branch.

---

## License

This project is licensed under the [GNU General Public License v3.0](LICENSE).
