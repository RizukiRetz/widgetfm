import { createClient, type Client } from "@libsql/client";
import {
  INITIAL_BLACKLISTED_HASHES,
  TURSO_AUTH_TOKEN,
  TURSO_DATABASE_URL,
} from "./config.js";

let _client: Client | null = null;

export function getDb(): Client {
  if (!_client) {
    _client = createClient({
      url: TURSO_DATABASE_URL,
      authToken: TURSO_AUTH_TOKEN,
    });
  }
  return _client;
}

/**
 * Canonical normalized artist key (lowercase + trim + collapsed whitespace).
 * Ensures casing variants like "Almost Monday" vs "almost monday" and
 * "RENforshort" vs "renforshort" always map to the same artist.
 */
export function normalizeArtistKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

const LFM_HASH_RE = /(?:770x0|avatar170s|avatar300s|300x300)\/([0-9a-f]{32})/i;

/** Extract a 32-char MD5 Last.fm image hash from either a direct or wsrv.nl URL. */
export function extractLastFmHash(url: string): string | null {
  const m = LFM_HASH_RE.exec(url);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** Infer image source label from URL host. */
export function inferSourceFromUrl(
  url: string
): "lastfm" | "audiodb" | "spotify" | "deezer" | "manual" {
  const lower = url.toLowerCase();
  if (lower.includes("lastfm") || lower.includes("fastly.net")) return "lastfm";
  if (lower.includes("theaudiodb.com")) return "audiodb";
  if (lower.includes("i.scdn.co")) return "spotify";
  if (lower.includes("dzcdn.net") || lower.includes("deezer.com")) return "deezer";
  return "manual";
}

export async function initDb(): Promise<void> {
  const db = getDb();

  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS artist_images (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_key       TEXT NOT NULL,
        artist_name      TEXT NOT NULL,
        source           TEXT NOT NULL,
        original_url     TEXT NOT NULL,
        cached_url       TEXT,
        lastfm_hash      TEXT,
        is_blacklisted   INTEGER NOT NULL DEFAULT 0,
        width            INTEGER,
        height           INTEGER,
        fetched_at       INTEGER NOT NULL,
        expires_at       INTEGER,
        last_checked_at  INTEGER,
        attempt_count    INTEGER NOT NULL DEFAULT 0,
        UNIQUE (artist_key, original_url)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_artist_images_key
        ON artist_images (artist_key, is_blacklisted)`,
      `CREATE INDEX IF NOT EXISTS idx_artist_images_hash
        ON artist_images (lastfm_hash)`,
      `CREATE TABLE IF NOT EXISTS artist_fetch_state (
        artist_key       TEXT PRIMARY KEY,
        artist_name      TEXT NOT NULL,
        last_attempt_at  INTEGER NOT NULL,
        next_retry_at    INTEGER NOT NULL,
        attempt_count    INTEGER NOT NULL DEFAULT 1,
        last_error       TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS blacklisted_hashes (
        hash         TEXT PRIMARY KEY,
        reason       TEXT,
        created_at   INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS track_id_map (
        spotify_track_id  TEXT PRIMARY KEY,
        statsfm_track_id  INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      )`,
    ],
    "write"
  );

  // Seed initial blacklisted hashes idempotently
  const now = Math.floor(Date.now() / 1000);
  for (const item of INITIAL_BLACKLISTED_HASHES) {
    await db.execute({
      sql: `INSERT OR IGNORE INTO blacklisted_hashes (hash, reason, created_at)
            VALUES (?, ?, ?)`,
      args: [item.hash.toLowerCase(), item.reason, now],
    });
  }
}

export async function getBlacklistedHashes(): Promise<Set<string>> {
  const db = getDb();
  const res = await db.execute(`SELECT hash FROM blacklisted_hashes`);
  const set = new Set<string>();
  for (const row of res.rows) {
    const h = String(row.hash ?? "").toLowerCase();
    if (h) set.add(h);
  }
  return set;
}

export async function getMappedStatsFmTrackId(
  spotifyTrackId: string
): Promise<number | null> {
  if (!spotifyTrackId) return null;
  const db = getDb();
  const res = await db.execute({
    sql: `SELECT statsfm_track_id FROM track_id_map WHERE spotify_track_id = ? LIMIT 1`,
    args: [spotifyTrackId],
  });
  const row = res.rows[0];
  if (!row) return null;
  const id = Number(row.statsfm_track_id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

export async function upsertTrackIdMap(
  spotifyTrackId: string,
  statsfmTrackId: number
): Promise<void> {
  if (!spotifyTrackId || !Number.isFinite(statsfmTrackId) || statsfmTrackId <= 0) {
    return;
  }
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  await db.execute({
    sql: `INSERT INTO track_id_map (spotify_track_id, statsfm_track_id, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(spotify_track_id) DO UPDATE SET
            statsfm_track_id = excluded.statsfm_track_id,
            updated_at = excluded.updated_at`,
    args: [spotifyTrackId, statsfmTrackId, now],
  });
}
