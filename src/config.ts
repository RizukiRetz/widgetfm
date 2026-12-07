import "dotenv/config";

export type StatSlotType =
  | "scrobbles"
  | "totalalbums"
  | "totalartists"
  | "totaltracks"
  | "topartist"
  | "toptrack"
  | "topalbum"
  | "hoursstreamed"
  | "minutesstreamed";

export type StatSlotPeriod =
  | "overall"
  | "7day"
  | "1month"
  | "3month"
  | "6month"
  | "12month";

export type TopArtistsRange = "lifetime" | "months" | "weeks";

// ── Credentials & Environment ────────────────────────────────────────────────
export const STATSFM_USERNAME = (process.env.STATSFM_USERNAME ?? "").trim();
export const LASTFM_USERNAME = (
  process.env.LAST_FM_USERNAME ??
  process.env.LASTFM_USERNAME ??
  ""
).trim();

// Multi-key Last.fm API key chain (automatic failover: key #1 → key #2 → ...).
// Supports LASTFM_API_KEYS="key1,key2" and/or individual API_KEY / API_KEY_2 / LASTFM_API_KEY_* vars.
function parseLastFmApiKeys(): readonly string[] {
  const rawList: string[] = [];
  const csv = (process.env.LASTFM_API_KEYS ?? "").trim();
  if (csv) {
    for (const part of csv.split(/[\s,;]+/)) {
      if (part.trim()) rawList.push(part.trim());
    }
  }
  const singles = [
    process.env.LASTFM_API_KEY,
    process.env.API_KEY,
    process.env.LASTFM_API_KEY_2,
    process.env.API_KEY_2,
    process.env.LASTFM_API_KEY_FALLBACK,
    process.env.LASTFM_API_KEY_3,
    process.env.API_KEY_3,
  ];
  for (const s of singles) {
    const clean = (s ?? "").trim();
    if (clean) rawList.push(clean);
  }
  return Array.from(new Set(rawList));
}

export const LASTFM_API_KEYS: readonly string[] = parseLastFmApiKeys();
export const USER_ID = (process.env.USER_ID ?? "").trim();

export const LS_APPLICATION_ID = (process.env.APPLICATION_ID ?? "").trim();
export const LS_BOT_TOKEN = (process.env.BOT_TOKEN ?? "").trim();

export const TA_APPLICATION_ID = (process.env.TOPARTISTS_APPLICATION_ID ?? "").trim();
export const TA_BOT_TOKEN = (process.env.TOPARTISTS_BOT_TOKEN ?? "").trim();

export const SPOTIFY_CLIENT_ID = (process.env.SPOTIFY_CLIENT_ID ?? "").trim();
export const SPOTIFY_CLIENT_SECRET = (process.env.SPOTIFY_CLIENT_SECRET ?? "").trim();
export const SPOTIFY_REFRESH_TOKEN = (process.env.SPOTIFY_REFRESH_TOKEN ?? "").trim();

// Database: defaults to local SQLite file:./dev.db when TURSO_DATABASE_URL is unset
export const TURSO_DATABASE_URL =
  (process.env.TURSO_DATABASE_URL ?? "").trim() || "file:./dev.db";
export const TURSO_AUTH_TOKEN = (process.env.TURSO_AUTH_TOKEN ?? "").trim() || undefined;

// ── Widget Toggles ───────────────────────────────────────────────────────────
export const ENABLE_LISTENING_STATS = true;
export const ENABLE_TOP_ARTISTS = true;

// ── Artist Images (bannermini + Top Artists) ─────────────────────────────────
export const ARTIST_IMAGE_ENABLED = true;
export const AUDIODB_FALLBACK_URL: string | null = null;
export const DEBUG = (process.env.DEBUG ?? "").toLowerCase() === "true";

// ── npcount Subtitle Formatting ──────────────────────────────────────────────
export const NPCOUNT_SPLIT_LINES = false;
export const NPCOUNT_TOTAL_MAX_LEN = 34;

// ── Polling Intervals (milliseconds) ─────────────────────────────────────────
// Discord widget profile PATCH rate limit is ~3 req / ~60s per application.
export const LS_FAST_INTERVAL_MS = 20_000;
export const LS_SLOW_INTERVAL_MS = 60_000;

export const TOPARTISTS_RANGE: TopArtistsRange = "lifetime";
export const TOPARTISTS_ROTATE = true;
export const ROTATION_INTERVAL_MS = 25_000;
export const STATIC_INTERVAL_MS = 120_000;

export const ROTATION_ORDER: readonly TopArtistsRange[] = [
  "lifetime",
  "months",
  "weeks",
];
export const ROTATION_LABELS: Record<TopArtistsRange, string> = {
  lifetime: "All Time",
  months: "6 Months",
  weeks: "30 Days",
};

// Empty string → auto-generates "stats.fm/{STATSFM_USERNAME}"
export const TA_SUBTITLE3 = "";

// ── Listening Stats — Configurable Stat Slots ────────────────────────────────
export const LS_SLOTS: readonly { type: StatSlotType; period: StatSlotPeriod }[] = [
  { type: "totaltracks", period: "overall" },     // lsstat1
  { type: "totalalbums", period: "overall" },     // lsstat2
  { type: "totalartists", period: "overall" },    // lsstat3
  { type: "scrobbles", period: "overall" },       // lsstat4
  { type: "hoursstreamed", period: "overall" },   // lsstat5
  { type: "minutesstreamed", period: "overall" }, // lsstat6
];

export const LS_MINI_SLOT: { type: StatSlotType; period: StatSlotPeriod } = {
  type: "totaltracks",
  period: "overall",
};

export const LS_PERIOD_LABELS: Record<string, string> = {
  overall: "All Time",
  "7day": "7-Day",
  "1month": "30-Day",
  "3month": "3-Month",
  "6month": "6-Month",
  "12month": "12-Month",
};

export const LS_TYPE_LABELS: Record<StatSlotType, string> = {
  scrobbles: "Scrobbles",
  totalalbums: "Total Albums",
  totalartists: "Total Artists",
  totaltracks: "Total Songs",
  topartist: "Top Artist",
  toptrack: "Top Song",
  topalbum: "Top Album",
  hoursstreamed: "Hours Listened",
  minutesstreamed: "Minutes Listened",
};

// ── Image Pool & Fail-Fast Timing ────────────────────────────────────────────
// Successful artist pools are permanent (expires_at = NULL, IMAGE_CACHE_TTL_DAYS = 0).
// Empty/failed pools retry every 10 hours (per owner decision).
export const IMAGE_CACHE_TTL_DAYS = 0;
export const EMPTY_POOL_RETRY_MS = 10 * 3_600 * 1_000; // 10 hours
export const IMAGE_CACHE_MEM_TTL_MS = 5 * 60 * 1_000;  // 5 minutes (so admin edits show up without restart)

export const POOL_MAX_IMAGES = 40;
export const POOL_MAX_PAGES = 2;

// Fail-fast limits so Last.fm Client Challenge / 406 never stalls fallback
export const LASTFM_TIMEOUT_MS = 3_500;
export const LASTFM_COOLDOWN_MS = 15 * 60 * 1_000; // 15 minutes circuit breaker on challenge/406
export const FALLBACK_TIMEOUT_MS = 2_500;

export const INITIAL_BLACKLISTED_HASHES: readonly { hash: string; reason: string }[] = [
  {
    hash: "1b484577562c41de80266987ec06efb7",
    reason: "wrong photo on Kyra Fields page",
  },
];

// ── API Endpoints & Headers ──────────────────────────────────────────────────
export const LASTFM_API_BASE = "https://ws.audioscrobbler.com/2.0/";
export const STATSFM_API_BASE = "https://api-v2.stats.fm/api/v1";
export const STATSFM_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  Accept: "application/json",
};

export const LASTFM_GALLERY_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.last.fm/",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "same-origin",
  "Sec-Fetch-User": "?1",
};
