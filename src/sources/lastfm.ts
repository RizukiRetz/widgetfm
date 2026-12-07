import {
  DEBUG,
  LASTFM_API_BASE,
  LASTFM_API_KEYS,
  LASTFM_USERNAME,
} from "../config.js";
import { fetchWithTimeout } from "../http.js";
import { stripExplicit } from "../npcount.js";

const KEY_INVALID_COOLDOWN_MS = 6 * 3_600 * 1_000; // 6 hours for expired/invalid/suspended keys
const KEY_RATELIMIT_COOLDOWN_MS = 2 * 60 * 1_000;  // 2 minutes for rate-limited keys
const LASTFM_API_TIMEOUT_MS = 5_000;

// Last.fm API error codes indicating the API key itself is invalid/expired/suspended
const KEY_AUTH_ERROR_CODES = new Set([4, 10, 26]);
// Last.fm API error code for rate limiting
const KEY_RATELIMIT_ERROR_CODES = new Set([29]);
// Last.fm transient server error codes
const TRANSIENT_ERROR_CODES = new Set([8, 11, 16]);

interface KeyHealth {
  blockedUntil: number;
  reason: string;
}

const _keyHealth = new Map<string, KeyHealth>();

export const isLastFmPlayCountAvailable = Boolean(
  LASTFM_USERNAME && LASTFM_API_KEYS.length > 0
);

/** Mask an API key for safe logging (never prints full secret). */
export function maskApiKey(key: string): string {
  const clean = key.trim();
  if (clean.length <= 8) return "****";
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

export function getLastFmKeySummary(keys: readonly string[] = LASTFM_API_KEYS): string {
  if (keys.length === 0) return "none";
  return `${keys.length} key(s): ${keys.map(maskApiKey).join(" → ")}`;
}

export function resetLastFmKeyStates(): void {
  _keyHealth.clear();
}

export function getLastFmKeyState(key: string): KeyHealth | undefined {
  return _keyHealth.get(key);
}

type LastFmCallResult =
  | { ok: true; data: any; keyIndex: number }
  | { ok: false; kind: "not_found" | "all_keys_failed"; errorCode?: number; message?: string };

/**
 * Execute a Last.fm API request using the configured key chain with automatic failover.
 * - On invalid/expired/suspended key (error 10, 26, 4 or HTTP 401/403): blocks that key
 *   for 6 hours and immediately retries with the next key.
 * - On rate limit (error 29 or HTTP 429): blocks that key for 2 minutes and retries with next key.
 * - On normal lookup miss (error 6 Track/User not found): returns immediately without blaming key.
 */
async function callLastFmWithFailover(
  buildUrl: (apiKey: string) => string,
  keys: readonly string[] = LASTFM_API_KEYS
): Promise<LastFmCallResult> {
  if (keys.length === 0) {
    return { ok: false, kind: "all_keys_failed", message: "No Last.fm API keys configured" };
  }

  const now = Date.now();
  let lastErrMsg = "All Last.fm API keys failed or are in cooldown";

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const health = _keyHealth.get(key);
    if (health && now < health.blockedUntil) {
      if (DEBUG) {
        const remMin = Math.ceil((health.blockedUntil - now) / 60_000);
        console.log(
          `[Last.fm] Skipping key #${i + 1} (${maskApiKey(key)}) — ${health.reason} (${remMin}m left)`
        );
      }
      continue;
    }

    const url = buildUrl(key);
    try {
      const res = await fetchWithTimeout(
        url,
        {
          headers: {
            "User-Agent": "WidgetFM/2.0 (Discord Profile Widget)",
            Accept: "application/json",
          },
        },
        LASTFM_API_TIMEOUT_MS
      );

      const data = (await res.json().catch(() => null)) as any;
      const errCode = typeof data?.error === "number" ? data.error : undefined;
      const errMsg = typeof data?.message === "string" ? data.message : `HTTP ${res.status}`;

      // 1. Key invalid / expired / suspended → rotate to next key immediately
      if (
        (errCode !== undefined && KEY_AUTH_ERROR_CODES.has(errCode)) ||
        (res.status === 401 || res.status === 403)
      ) {
        const reason = `error ${errCode ?? res.status}: ${errMsg}`;
        _keyHealth.set(key, {
          blockedUntil: Date.now() + KEY_INVALID_COOLDOWN_MS,
          reason,
        });
        const nextKey = keys[i + 1];
        console.warn(
          `[Last.fm] Key #${i + 1} (${maskApiKey(key)}) rejected (${reason})` +
            (nextKey
              ? ` → switching to key #${i + 2} (${maskApiKey(nextKey)})`
              : " → no more fallback keys, falling back to stats.fm")
        );
        lastErrMsg = reason;
        continue;
      }

      // 2. Rate limited → short cooldown & try next key
      if (
        (errCode !== undefined && KEY_RATELIMIT_ERROR_CODES.has(errCode)) ||
        res.status === 429
      ) {
        const reason = `rate limited (${errCode ?? 429})`;
        _keyHealth.set(key, {
          blockedUntil: Date.now() + KEY_RATELIMIT_COOLDOWN_MS,
          reason,
        });
        const nextKey = keys[i + 1];
        console.warn(
          `[Last.fm] Key #${i + 1} (${maskApiKey(key)}) rate limited` +
            (nextKey ? ` → switching to key #${i + 2} (${maskApiKey(nextKey)})` : "")
        );
        lastErrMsg = reason;
        continue;
      }

      // 3. Normal lookup miss (e.g. error 6: Track not found) — key is healthy!
      if (errCode !== undefined && !TRANSIENT_ERROR_CODES.has(errCode)) {
        return { ok: false, kind: "not_found", errorCode: errCode, message: errMsg };
      }

      // 4. Transient 5xx / service error → try next key if available
      if (!res.ok || !data || errCode !== undefined) {
        lastErrMsg = errMsg;
        continue;
      }

      // Success! Clear any prior stale health entry
      if (health) _keyHealth.delete(key);
      return { ok: true, data, keyIndex: i };
    } catch (err) {
      lastErrMsg = (err as Error)?.message ?? String(err);
      if (DEBUG) {
        console.warn(`[Last.fm] Key #${i + 1} (${maskApiKey(key)}) network error: ${lastErrMsg}`);
      }
      continue;
    }
  }

  return { ok: false, kind: "all_keys_failed", message: lastErrMsg };
}

export interface LastFmTrackPlayCount {
  count: number;
  albumTitle: string | null;
  keyIndex: number;
  matchedArtist?: string;
}

async function querySingleArtistPlayCount(params: {
  username: string;
  artist: string;
  track: string;
  keys: readonly string[];
}): Promise<
  | { status: "ok"; result: LastFmTrackPlayCount }
  | { status: "not_found" }
  | { status: "all_keys_failed" }
> {
  const { username, artist, track, keys } = params;

  const attempts: Array<{ label: string; buildUrl: (apiKey: string) => string }> = [
    {
      label: "exact",
      buildUrl: (apiKey) => {
        const u = new URL(LASTFM_API_BASE);
        u.searchParams.set("method", "track.getInfo");
        u.searchParams.set("user", username);
        u.searchParams.set("artist", artist);
        u.searchParams.set("track", track);
        u.searchParams.set("format", "json");
        u.searchParams.set("api_key", apiKey);
        return u.toString();
      },
    },
  ];

  if (track.includes("+")) {
    attempts.push({
      label: "double-encoded-plus",
      buildUrl: (apiKey) => {
        const encUser = encodeURIComponent(username);
        const encArtist = encodeURIComponent(artist);
        const encTrack = encodeURIComponent(track).replace(/%2B/gi, "%252B");
        const encKey = encodeURIComponent(apiKey);
        return `${LASTFM_API_BASE}?method=track.getInfo&user=${encUser}&artist=${encArtist}&track=${encTrack}&format=json&api_key=${encKey}`;
      },
    });
  }

  attempts.push({
    label: "autocorrect",
    buildUrl: (apiKey) => {
      const u = new URL(LASTFM_API_BASE);
      u.searchParams.set("method", "track.getInfo");
      u.searchParams.set("user", username);
      u.searchParams.set("artist", artist);
      u.searchParams.set("track", track);
      u.searchParams.set("autocorrect", "1");
      u.searchParams.set("format", "json");
      u.searchParams.set("api_key", apiKey);
      return u.toString();
    },
  });

  for (const attempt of attempts) {
    const res = await callLastFmWithFailover(attempt.buildUrl, keys);
    if (res.ok) {
      const trackObj = res.data?.track;
      if (trackObj && trackObj.userplaycount !== undefined) {
        const rawCount = Number(trackObj.userplaycount);
        if (Number.isFinite(rawCount) && rawCount >= 0) {
          const rawAlbum =
            typeof trackObj.album?.title === "string"
              ? stripExplicit(trackObj.album.title)
              : "";
          if (DEBUG) {
            console.log(
              `[Last.fm] track.getInfo (${artist} / ${attempt.label}, key #${res.keyIndex + 1}): ${rawCount} plays | album='${rawAlbum}'`
            );
          }
          return {
            status: "ok",
            result: {
              count: Math.trunc(rawCount),
              albumTitle: rawAlbum || null,
              keyIndex: res.keyIndex,
              matchedArtist: artist,
            },
          };
        }
      }
      return { status: "not_found" };
    }

    if (res.kind === "all_keys_failed") {
      return { status: "all_keys_failed" };
    }

    if (DEBUG) {
      console.log(
        `[Last.fm] track.getInfo (${artist} / ${attempt.label}) miss: ${res.message ?? "not found"}`
      );
    }
  }

  return { status: "not_found" };
}

/**
 * Fetch per-user real-time track play count via Last.fm `track.getInfo`.
 *
 * Supports multi-artist collab tracks: queries primary artist first; if `userplaycount === 0`
 * (or not found) and additional collab artists exist (e.g. when stats.fm reverses artist order
 * like "Chris James, dee holt" vs Spotify's "dee holt, Chris James"), checks the remaining
 * candidate artists and returns the highest play count.
 *
 * Returns `{ count, albumTitle }` on success, or `null` when Last.fm is unconfigured,
 * all API keys fail/expire, or the track cannot be resolved (signaling caller to fall back
 * to stats.fm).
 */
export async function getLastFmTrackPlayCount(params: {
  artist: string;
  displayArtist?: string;
  candidateArtists?: string[];
  track: string;
  username?: string;
  keysOverride?: readonly string[];
}): Promise<LastFmTrackPlayCount | null> {
  const username = (params.username ?? LASTFM_USERNAME).trim();
  const keys = params.keysOverride ?? LASTFM_API_KEYS;
  const primary = params.artist.trim();
  const displayArtist = (params.displayArtist ?? "").trim();
  const track = params.track.trim();

  if (!username || keys.length === 0 || !primary || !track) {
    return null;
  }

  // Deduplicated ordered candidate artists (primary first, then any collab artists, then full display string)
  const artistsToTry: string[] = [];
  const seenLower = new Set<string>();
  const addArtist = (name: string | undefined) => {
    const clean = (name ?? "").trim();
    if (!clean || clean.toLowerCase() === "unknown") return;
    const low = clean.toLowerCase();
    if (seenLower.has(low)) return;
    seenLower.add(low);
    artistsToTry.push(clean);
  };

  addArtist(primary);
  for (const a of params.candidateArtists ?? []) {
    addArtist(a);
  }
  if (displayArtist) {
    for (const part of displayArtist.split(/,\s*/)) {
      addArtist(part);
    }
    addArtist(displayArtist);
  }

  let bestResult: LastFmTrackPlayCount | null = null;

  for (const candidate of artistsToTry.slice(0, 4)) {
    const q = await querySingleArtistPlayCount({
      username,
      artist: candidate,
      track,
      keys,
    });

    if (q.status === "all_keys_failed") {
      return bestResult;
    }

    if (q.status === "ok") {
      // Fast path: found actual scrobbles (>0) on first/preferred artist → done immediately!
      if (q.result.count > 0) {
        if (!bestResult || q.result.count > bestResult.count) {
          return q.result;
        }
      }
      // Keep 0-play result as fallback while checking collab artist(s) in case artist order was reversed
      if (!bestResult) {
        bestResult = q.result;
      }
    }
  }

  return bestResult;
}
