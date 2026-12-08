import {
  DEBUG,
  EMPTY_POOL_RETRY_MS,
  FALLBACK_TIMEOUT_MS,
  IMAGE_CACHE_MEM_TTL_MS,
  LASTFM_COOLDOWN_MS,
  LASTFM_GALLERY_HEADERS,
  LASTFM_TIMEOUT_MS,
  POOL_MAX_IMAGES,
  POOL_MAX_PAGES,
} from "./config.js";
import {
  extractLastFmHash,
  getBlacklistedHashes,
  getDb,
  normalizeArtistKey,
} from "./db.js";
import { fetchWithTimeout, sleep } from "./http.js";
import {
  getArtistImageById,
  getArtistImageByTrackId,
  searchArtistImage,
} from "./sources/spotify.js";

export interface PoolCandidate {
  source: "lastfm" | "spotify" | "audiodb";
  originalUrl: string;
  cachedUrl: string;
  lastfmHash: string | null;
}

export interface FetchPoolOptions {
  spotifyArtistId?: string | null;
  spotifyTrackId?: string | null;
}

export interface FastPoolLookup {
  urls: string[];
  needsFetch: boolean;
  artistKey: string;
}

// ── In-memory short-TTL cache (5m so admin edits take effect without restart) ──
const _memCache = new Map<string, { ts: number; urls: string[] }>();

// ── In-flight dedup: max 1 active external fetch per artist_key (E6) ─────────
const _inFlight = new Map<string, Promise<string[]>>();

// ── Last.fm fail-fast circuit breaker (15m cooldown on Challenge / 406) ──────
let _lastFmCooldownUntil = 0;

export function isLastFmInCooldown(): boolean {
  return Date.now() < _lastFmCooldownUntil;
}

export function resetLastFmCooldownForTest(): void {
  _lastFmCooldownUntil = 0;
}

export function invalidateArtistMemCache(artistName: string): void {
  _memCache.delete(normalizeArtistKey(artistName));
}

/**
 * Split collaboration strings (", ", " & ", " feat. ", " ft. ", " x ") into
 * clean single artist names, keeping the primary artist first (§3.3).
 */
export function splitCollabArtists(artistName: string): string[] {
  const raw = artistName.trim();
  if (!raw) return [];

  // Avoid splitting well-known single band names containing '&' only if needed;
  // try exact name first only if it has no explicit collab separator.
  const parts = raw
    .split(/\s*(?:,\s*|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+&\s+|\s+x\s+)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);

  return parts.length > 0 ? [...new Set(parts)] : [raw];
}

function toWsrvSquare(rawUrl: string): string {
  const clean = rawUrl.replace(/^https?:\/\//i, "");
  return `https://wsrv.nl/?url=${clean}&w=300&h=300&fit=cover&a=entropy&output=jpg&q=80`;
}

const VALID_LFM_HASH_RE = /^[0-9a-f]{32}$/i;
const AVATAR170_SRC_RE = /https?:\/\/[^"'\s<>]*avatar170s\/([0-9a-f]{32}(?:\.[a-z0-9]+)?)/gi;
const PAGINATION_PAGE_RE = /class="[^"]*pagination-page[^"]*"[^>]*>\s*(\d+)\s*</gi;
const CHALLENGE_MARKERS = [
  "client challenge",
  "/_fs-ch-",
  "cf-challenge",
  "just a moment",
  "access denied",
  "captcha",
];

/**
 * Last.fm gallery primary fetcher — strict fail-fast (3.5s timeout, 0 retries,
 * loud challenge detection, 15m circuit-breaker cooldown on Challenge/406).
 * Never attempts to solve or bypass anti-bot challenges.
 */
export async function fetchLastFmGalleryFailFast(
  artistName: string,
  blacklisted: Set<string>,
  label = "ImagePool"
): Promise<{ candidates: PoolCandidate[]; challenged: boolean; error?: string }> {
  if (!artistName) return { candidates: [], challenged: false };

  if (isLastFmInCooldown()) {
    const remMin = Math.ceil((_lastFmCooldownUntil - Date.now()) / 60_000);
    if (DEBUG) {
      console.log(
        `[${label}] Last.fm skipped (cooldown ${remMin}m left) for '${artistName}'`
      );
    }
    return { candidates: [], challenged: true, error: "lastfm_cooldown" };
  }

  const encoded = encodeURIComponent(artistName).replace(/%20/g, "+");
  const baseUrl = `https://www.last.fm/music/${encoded}/+images`;

  const candidates: PoolCandidate[] = [];
  const seenHash = new Set<string>();
  let totalPages = 1;

  for (let page = 1; page <= POOL_MAX_PAGES; page++) {
    if (candidates.length >= POOL_MAX_IMAGES || page > totalPages) break;

    const url = page === 1 ? baseUrl : `${baseUrl}?page=${page}`;
    try {
      const res = await fetchWithTimeout(
        url,
        { headers: LASTFM_GALLERY_HEADERS },
        LASTFM_TIMEOUT_MS
      );

      if (res.status === 406) {
        _lastFmCooldownUntil = Date.now() + LASTFM_COOLDOWN_MS;
        console.warn(
          `[${label}] Last.fm HTTP 406 for '${artistName}' — activating 15m cooldown, falling back`
        );
        return { candidates, challenged: true, error: "http_406" };
      }

      if (!res.ok) {
        console.warn(
          `[${label}] Last.fm HTTP ${res.status} for '${artistName}' (page ${page}) — failing fast`
        );
        return { candidates, challenged: false, error: `http_${res.status}` };
      }

      const html = await res.text();
      const lower = html.toLowerCase();
      const hitMarker = CHALLENGE_MARKERS.find((m) => lower.includes(m));

      if (hitMarker) {
        _lastFmCooldownUntil = Date.now() + LASTFM_COOLDOWN_MS;
        console.warn(
          `[${label}] Last.fm challenge '${hitMarker}' (HTTP ${res.status}, ${html.length}B) for '${artistName}' — 15m cooldown, falling back`
        );
        return { candidates, challenged: true, error: `challenge:${hitMarker}` };
      }

      if (page === 1) {
        let maxPage = 1;
        for (const m of html.matchAll(PAGINATION_PAGE_RE)) {
          const n = Number(m[1]);
          if (Number.isFinite(n) && n > maxPage) maxPage = n;
        }
        totalPages = maxPage;
      }

      let foundThisPage = 0;
      for (const m of html.matchAll(AVATAR170_SRC_RE)) {
        const rawSrc = m[0];
        const imgFile = m[1] ?? "";
        const hashName = imgFile.split(".")[0]?.toLowerCase() ?? "";

        if (!VALID_LFM_HASH_RE.test(hashName)) continue;
        if (blacklisted.has(hashName) || seenHash.has(hashName)) continue;

        seenHash.add(hashName);
        const fullUrl = rawSrc.replace("avatar170s", "770x0");
        candidates.push({
          source: "lastfm",
          originalUrl: fullUrl,
          cachedUrl: toWsrvSquare(fullUrl),
          lastfmHash: hashName,
        });
        foundThisPage++;

        if (candidates.length >= POOL_MAX_IMAGES) break;
      }

      // Loud detection: small body with 0 images is likely a silent block/challenge
      if (page === 1 && foundThisPage === 0 && html.length < 15_000) {
        _lastFmCooldownUntil = Date.now() + LASTFM_COOLDOWN_MS;
        console.warn(
          `[${label}] Last.fm suspicious empty page (${html.length}B, 0 imgs) for '${artistName}' — 15m cooldown, falling back`
        );
        return { candidates: [], challenged: true, error: "suspicious_empty_page" };
      }

      if (page < Math.min(totalPages, POOL_MAX_PAGES) && candidates.length < POOL_MAX_IMAGES) {
        await sleep(300);
      }
    } catch (err) {
      console.warn(
        `[${label}] Last.fm timeout/error for '${artistName}' (page ${page}): ${(err as Error)?.message ?? err} — failing fast`
      );
      return { candidates, challenged: false, error: (err as Error)?.message ?? "fetch_error" };
    }
  }

  return { candidates, challenged: false };
}

async function fetchAudioDbByName(
  artistName: string,
  timeoutMs = FALLBACK_TIMEOUT_MS
): Promise<PoolCandidate[]> {
  if (!artistName) return [];
  try {
    const res = await fetchWithTimeout(
      `https://www.theaudiodb.com/api/v1/json/123/search.php?s=${encodeURIComponent(artistName)}`,
      { headers: { Accept: "application/json" } },
      timeoutMs
    );
    if (!res.ok) return [];
    const data = (await res.json()) as any;
    const artists: any[] = Array.isArray(data?.artists) ? data.artists : [];
    if (artists.length === 0) return [];

    // Strict exact case-insensitive name match only — avoid homonym/partial mismatches
    const targetLower = artistName.trim().toLowerCase();
    const match = artists.find(
      (a) => String(a?.strArtist ?? "").trim().toLowerCase() === targetLower
    );
    if (!match) return [];

    const out: PoolCandidate[] = [];
    const thumb = String(match.strArtistThumb ?? "").trim();
    if (thumb) {
      out.push({
        source: "audiodb",
        originalUrl: thumb,
        cachedUrl: thumb,
        lastfmHash: null,
      });
    }

    for (const key of [
      "strArtistFanart",
      "strArtistFanart2",
      "strArtistFanart3",
      "strArtistFanart4",
    ]) {
      const fanart = String(match[key] ?? "").trim();
      if (fanart) {
        out.push({
          source: "audiodb",
          originalUrl: fanart,
          cachedUrl: toWsrvSquare(fanart),
          lastfmHash: null,
        });
      }
    }

    return out;
  } catch {
    return [];
  }
}

async function resolveSpotifyArtistExact(
  artistName: string,
  opts?: FetchPoolOptions
): Promise<string | null> {
  // 1. Exact Spotify Artist ID (zero homonym risk)
  if (opts?.spotifyArtistId) {
    const byId = await getArtistImageById(opts.spotifyArtistId, FALLBACK_TIMEOUT_MS);
    if (byId) return byId;
  }
  // 2. Exact Spotify Track ID → primary artist ID → artist image (zero homonym risk)
  if (opts?.spotifyTrackId) {
    const byTrack = await getArtistImageByTrackId(
      opts.spotifyTrackId,
      FALLBACK_TIMEOUT_MS
    );
    if (byTrack) return byTrack;
  }
  // 3. Strict exact name match search fallback
  return searchArtistImage(artistName, FALLBACK_TIMEOUT_MS);
}

/**
 * Fast parallel fallback (Spotify exact artist ID/match + TheAudioDB exact match).
 * Deezer was removed due to homonym mismatches (e.g. "morgen").
 * Worst-case latency is bounded to FALLBACK_TIMEOUT_MS (~2.5s total).
 */
async function fetchParallelFallback(
  artistName: string,
  opts?: FetchPoolOptions
): Promise<PoolCandidate[]> {
  const [spRes, adRes] = await Promise.allSettled([
    resolveSpotifyArtistExact(artistName, opts),
    fetchAudioDbByName(artistName, FALLBACK_TIMEOUT_MS),
  ]);

  const out: PoolCandidate[] = [];
  if (spRes.status === "fulfilled" && spRes.value) {
    out.push({
      source: "spotify",
      originalUrl: spRes.value,
      cachedUrl: spRes.value,
      lastfmHash: null,
    });
  }
  if (adRes.status === "fulfilled") {
    out.push(...adRes.value);
  }
  return out;
}

/**
 * Non-blocking cache lookup: checks 5-min in-memory Map, then DB (artist_images
 * + artist_fetch_state 10-hour retry gate). Never performs external HTTP calls.
 */
export async function getCachedPoolFast(artistName: string): Promise<FastPoolLookup> {
  const artistKey = normalizeArtistKey(artistName);
  if (!artistKey) {
    return { urls: [], needsFetch: false, artistKey: "" };
  }

  // 1. Check 5-minute in-memory cache
  const mem = _memCache.get(artistKey);
  if (mem && Date.now() - mem.ts < IMAGE_CACHE_MEM_TTL_MS) {
    return {
      urls: mem.urls,
      needsFetch: false,
      artistKey,
    };
  }

  // 2. Check DB artist_images (normalized casing lookup §4.2)
  const db = getDb();
  const [imgRes, blacklisted] = await Promise.all([
    db.execute({
      sql: `SELECT cached_url, original_url, lastfm_hash
            FROM artist_images
            WHERE artist_key = ? AND is_blacklisted = 0`,
      args: [artistKey],
    }),
    getBlacklistedHashes(),
  ]);

  const urls: string[] = [];
  const seen = new Set<string>();
  for (const row of imgRes.rows) {
    const hash = row.lastfm_hash ? String(row.lastfm_hash).toLowerCase() : null;
    if (hash && blacklisted.has(hash)) continue;
    const u = String(row.cached_url || row.original_url || "").trim();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    urls.push(u);
  }

  if (urls.length > 0) {
    _memCache.set(artistKey, { ts: Date.now(), urls });
    return { urls, needsFetch: false, artistKey };
  }

  // 3. No images in DB → check 10-hour retry gate in artist_fetch_state
  const stateRes = await db.execute({
    sql: `SELECT next_retry_at FROM artist_fetch_state WHERE artist_key = ? LIMIT 1`,
    args: [artistKey],
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const nextRetry = Number(stateRes.rows[0]?.next_retry_at ?? 0);

  if (stateRes.rows.length > 0 && nextRetry > nowSec) {
    // Still inside 10-hour retry cooldown — cache empty in memory for 5m
    _memCache.set(artistKey, { ts: Date.now(), urls: [] });
    return { urls: [], needsFetch: false, artistKey };
  }

  return { urls: [], needsFetch: true, artistKey };
}

/**
 * Fetch an artist's image pool from external sources and persist to DB.
 * Deduplicated in-flight per artist_key (E6).
 *
 * Source chain:
 *   1. Last.fm /+images gallery (3.5s fail-fast, 15m cooldown on Challenge/406)
 *   2. Fast parallel fallback: Spotify Artist Search + Deezer + TheAudioDB (<=2.5s)
 */
export function fetchAndStorePool(
  artistName: string,
  label = "ImagePool",
  opts?: FetchPoolOptions
): Promise<string[]> {
  const artistKey = normalizeArtistKey(artistName);
  if (!artistKey) return Promise.resolve([]);

  const existing = _inFlight.get(artistKey);
  if (existing) return existing;

  const job = (async (): Promise<string[]> => {
    const db = getDb();
    const blacklisted = await getBlacklistedHashes();
    const searchNames = splitCollabArtists(artistName);
    const primaryQuery = searchNames[0] ?? artistName.trim();

    // 1. Primary: Last.fm gallery (fail-fast)
    const lfm = await fetchLastFmGalleryFailFast(primaryQuery, blacklisted, label);
    let candidates: PoolCandidate[] = [...lfm.candidates];
    let lastError = lfm.error ?? null;

    // 2. Fast parallel fallback if Last.fm returned 0 images
    if (candidates.length === 0) {
      const fb = await fetchParallelFallback(primaryQuery, opts);
      candidates.push(...fb);
      if (fb.length > 0) {
        console.log(
          `[${label}] Pool '${artistName}': +${fb.length} images via parallel fallback (${[...new Set(fb.map((c) => c.source))].join("+")})`
        );
      }
    } else {
      console.log(
        `[${label}] Pool '${artistName}': +${candidates.length} images via Last.fm`
      );
    }

    // Dedupe & filter blacklisted hashes before DB insert
    const seenOrig = new Set<string>();
    const seenHash = new Set<string>();
    const clean: PoolCandidate[] = [];

    for (const c of candidates) {
      const hash = c.lastfmHash ?? extractLastFmHash(c.originalUrl);
      if (hash && (blacklisted.has(hash) || seenHash.has(hash))) continue;
      if (seenOrig.has(c.originalUrl)) continue;
      seenOrig.add(c.originalUrl);
      if (hash) seenHash.add(hash);
      clean.push({ ...c, lastfmHash: hash });
      if (clean.length >= POOL_MAX_IMAGES) break;
    }

    const nowSec = Math.floor(Date.now() / 1000);

    if (clean.length > 0) {
      // Successful pool → permanent (expires_at = NULL) + clear fetch_state failure row
      const stmts: { sql: string; args: (string | number | null)[] }[] = clean.map(
        (c) => ({
          sql: `INSERT OR IGNORE INTO artist_images
                (artist_key, artist_name, source, original_url, cached_url, lastfm_hash, is_blacklisted, fetched_at, expires_at, attempt_count)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, 0)`,
          args: [
            artistKey,
            artistName.trim(),
            c.source,
            c.originalUrl,
            c.cachedUrl,
            c.lastfmHash,
            nowSec,
          ],
        })
      );
      stmts.push({
        sql: `DELETE FROM artist_fetch_state WHERE artist_key = ?`,
        args: [artistKey],
      });
      await db.batch(stmts, "write");

      const urls = clean.map((c) => c.cachedUrl);
      _memCache.set(artistKey, { ts: Date.now(), urls });
      return urls;
    }

    // Empty / failed pool → record 10-hour retry backoff (never permanently locked)
    const nextRetrySec = nowSec + Math.floor(EMPTY_POOL_RETRY_MS / 1000);
    await db.execute({
      sql: `INSERT INTO artist_fetch_state
            (artist_key, artist_name, last_attempt_at, next_retry_at, attempt_count, last_error)
            VALUES (?, ?, ?, ?, 1, ?)
            ON CONFLICT(artist_key) DO UPDATE SET
              artist_name = excluded.artist_name,
              last_attempt_at = excluded.last_attempt_at,
              next_retry_at = excluded.next_retry_at,
              attempt_count = artist_fetch_state.attempt_count + 1,
              last_error = excluded.last_error`,
      args: [artistKey, artistName.trim(), nowSec, nextRetrySec, lastError ?? "no_images_found"],
    });

    _memCache.set(artistKey, { ts: Date.now(), urls: [] });
    return [];
  })().finally(() => {
    _inFlight.delete(artistKey);
  });

  _inFlight.set(artistKey, job);
  return job;
}

/**
 * Convenience helper for Top Artists loop (checks DB/Map fast, fetches if needed).
 */
export async function getPoolOrFetch(
  artistName: string,
  label = "ImagePool"
): Promise<string[]> {
  const fast = await getCachedPoolFast(artistName);
  if (fast.urls.length > 0 || !fast.needsFetch) {
    return fast.urls;
  }
  return fetchAndStorePool(artistName, label);
}

// ── URL health cache (prevents sending broken 404/503 wsrv.nl URLs to Discord) ─
const _urlHealth = new Map<string, { ok: boolean; ts: number; ttlMs: number }>();
const URL_OK_TTL_MS = 60 * 60_000;      // 60 minutes
const URL_BAD_TTL_MS = 15 * 60_000;     // 15 minutes (4xx / non-image)
const URL_TIMEOUT_TTL_MS = 2 * 60_000;  // 2 minutes (transient cold-cache timeout / 5xx)
const URL_HEALTH_MAX_ENTRIES = 5_000;
const WSRV_CHECK_TIMEOUT_MS = 5_500;    // cold-cache wsrv.nl (cf=MISS) often takes 2-5s
const DIRECT_CHECK_TIMEOUT_MS = 4_000;

const WSRV_HOST_RE = /^https?:\/\/(?:wsrv\.nl|images\.weserv\.nl)\//i;
const PREFER_GET_HEALTH_RE =
  /^https?:\/\/(?:wsrv\.nl|images\.weserv\.nl|(?:lastfm|lastfm-img)\.freetls\.fastly\.net)\//i;
const LFM_RESIZE_URL_RE =
  /^https?:\/\/(?:lastfm|lastfm-img)\.freetls\.fastly\.net\/i\/u\/(?:770x0|ar0|avatar170s|avatar300s|300x300)\/([0-9a-f]{32}(?:\.[a-z0-9]+)?)$/i;

export function resetUrlHealthCacheForTest(): void {
  _urlHealth.clear();
}

/**
 * If `url` is a wsrv.nl proxy URL, derive a square-safe direct upstream fallback URL:
 *  - Last.fm `/i/u/770x0/<hash>` (non-square) → `https://lastfm.freetls.fastly.net/i/u/avatar300s/<hash>` (native 300×300 square crop)
 *  - TheAudioDB `/artist/fanart/` wrapped with `fit=cover` → `null` (16:9 widescreen would clip in bannermini)
 *  - Other URLs → unwrapped `https://...` upstream URL
 * Returns `null` if `url` is not a wsrv.nl URL or has no square-safe direct fallback.
 */
export function unwrapWsrvDirectUrl(url: string): string | null {
  if (!WSRV_HOST_RE.test(url)) return null;
  try {
    const parsed = new URL(url);
    const inner = (parsed.searchParams.get("url") ?? "").trim();
    if (!inner) return null;
    const direct = /^https?:\/\//i.test(inner)
      ? inner
      : `https://${inner.replace(/^\/+/, "")}`;

    // Convert Last.fm non-square (770x0 / ar0 / avatar170s) to native 300x300 square crop
    // and normalize legacy lastfm-img host to lastfm.freetls.fastly.net.
    const lfmMatch = LFM_RESIZE_URL_RE.exec(direct);
    if (lfmMatch?.[1]) {
      return `https://lastfm.freetls.fastly.net/i/u/avatar300s/${lfmMatch[1]}`;
    }

    // Never unwrap 16:9 widescreen fanart when wsrv.nl was explicitly cropping it to square
    const fit = (parsed.searchParams.get("fit") ?? "").toLowerCase();
    if (fit === "cover" && /\/artist\/fanart\//i.test(direct)) {
      return null;
    }

    return direct;
  } catch {
    return null;
  }
}

/**
 * Verify a URL returns HTTP 2xx AND an `image/*` content-type before sending to Discord.
 * Uses `GET` (with immediate body cancel) for wsrv.nl and Fastly Last.fm because `HEAD`
 * frequently stalls on cold image-resizer misses, and allows 5.5s for cold wsrv.nl transforms.
 */
export async function isImageUrlHealthy(url: string): Promise<boolean> {
  if (!url) return false;
  const now = Date.now();
  const cached = _urlHealth.get(url);
  if (cached && now - cached.ts < cached.ttlMs) {
    return cached.ok;
  }

  const preferGet = PREFER_GET_HEALTH_RE.test(url);
  const timeoutMs = WSRV_HOST_RE.test(url)
    ? WSRV_CHECK_TIMEOUT_MS
    : DIRECT_CHECK_TIMEOUT_MS;

  let ok = false;
  let transientError = false;
  try {
    let res = await fetchWithTimeout(
      url,
      { method: preferGet ? "GET" : "HEAD" },
      timeoutMs
    );
    if (preferGet) {
      res.body?.cancel().catch(() => {});
    } else if (res.status === 405 || res.status === 403) {
      res = await fetchWithTimeout(url, { method: "GET" }, timeoutMs);
      res.body?.cancel().catch(() => {});
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    ok = res.status >= 200 && res.status < 300 && ct.startsWith("image/");
    if (!ok && res.status >= 500) {
      transientError = true;
    }
  } catch {
    ok = false;
    transientError = true;
  }

  if (_urlHealth.size >= URL_HEALTH_MAX_ENTRIES) {
    const oldestKey = _urlHealth.keys().next().value;
    if (oldestKey !== undefined) _urlHealth.delete(oldestKey);
  }
  const ttlMs = ok
    ? URL_OK_TTL_MS
    : transientError
      ? URL_TIMEOUT_TTL_MS
      : URL_BAD_TTL_MS;
  _urlHealth.set(url, { ok, ts: now, ttlMs });
  return ok;
}

async function firstHealthyCandidate(
  candidates: string[],
  checkFn: (url: string) => Promise<boolean>
): Promise<string | null> {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) {
    return (await checkFn(candidates[0]!)) ? candidates[0]! : null;
  }
  try {
    return await Promise.any(
      candidates.map(async (u) => {
        const ok = await checkFn(u);
        if (!ok) throw new Error("unhealthy");
        return u;
      })
    );
  } catch {
    return null;
  }
}

/**
 * Pick a random image from `pool` (preferring URLs !== `excludeUrl`) and verify it
 * loads as `200 image/*` in two passes:
 *   Pass 1: Try pool URLs as stored (preserving wsrv.nl square crop). Checks candidate #1
 *           first (fast path = 1 req), then races remaining candidates in parallel if #1 fails.
 *   Pass 2: Only if ALL Pass 1 candidates fail, try square-safe direct upstream fallbacks
 *           (e.g. Last.fm `avatar300s` 300×300, never raw horizontal `770x0`).
 *   Pass 3: Fall back to `fallbackUrl` (e.g. Lanyard/Spotify 640×640 cover art).
 */
export async function pickWorkingUrl(
  pool: string[],
  excludeUrl: string | null,
  fallbackUrl: string | null,
  label = "ImagePool",
  checkFn: (url: string) => Promise<boolean> = isImageUrlHealthy
): Promise<string | null> {
  if (pool.length === 0) return fallbackUrl;

  const alt = excludeUrl ? pool.filter((u) => u !== excludeUrl) : [...pool];
  // Fisher-Yates shuffle on candidate list
  for (let i = alt.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [alt[i], alt[j]] = [alt[j]!, alt[i]!];
  }

  // Push URLs recently cached as unhealthy behind fresh/healthy candidates
  let ordered = alt;
  if (checkFn === isImageUrlHealthy) {
    const now = Date.now();
    const freshOrOk: string[] = [];
    const knownBad: string[] = [];
    for (const u of alt) {
      const entry = _urlHealth.get(u);
      if (entry && !entry.ok && now - entry.ts < entry.ttlMs) {
        knownBad.push(u);
      } else {
        freshOrOk.push(u);
      }
    }
    ordered = [...freshOrOk, ...knownBad];
  }

  if (excludeUrl && pool.includes(excludeUrl)) {
    ordered.push(excludeUrl);
  }

  const maxTries = Math.min(5, ordered.length);
  const selected = ordered.slice(0, maxTries);

  // Pass 1: Prefer original pool URLs (wsrv.nl square / Spotify / AudioDB thumb)
  const first = selected[0]!;
  if (await checkFn(first)) {
    return first;
  }
  console.warn(`[${label}] Skipping unhealthy image URL: ${first}`);

  const rest = selected.slice(1);
  if (rest.length > 0) {
    const parallelHit = await firstHealthyCandidate(rest, checkFn);
    if (parallelHit) {
      return parallelHit;
    }
    for (const failed of rest) {
      console.warn(`[${label}] Skipping unhealthy image URL: ${failed}`);
    }
  }

  // Pass 2: Only when all checked pool URLs fail, try square-safe direct upstream fallbacks
  const directCandidates: string[] = [];
  const seenDirect = new Set<string>();
  for (const candidate of selected) {
    const direct = unwrapWsrvDirectUrl(candidate);
    if (direct && !seenDirect.has(direct)) {
      seenDirect.add(direct);
      directCandidates.push(direct);
    }
  }
  if (directCandidates.length > 0) {
    const directHit = await firstHealthyCandidate(directCandidates, checkFn);
    if (directHit) {
      console.warn(
        `[${label}] All checked wsrv.nl candidates failed → using square direct fallback: ${directHit}`
      );
      return directHit;
    }
  }

  if (fallbackUrl) {
    console.warn(`[${label}] All checked pool URLs failed → using fallback cover art`);
  }
  return fallbackUrl;
}

/**
 * Fire-and-forget cache warm-up for wsrv.nl / CDN URLs. Never awaited by callers.
 */
export function warmUrl(url: string | null | undefined): void {
  if (!url) return;
  fetchWithTimeout(url, { method: "GET" }, 4_000)
    .then((res) => res.body?.cancel().catch(() => {}))
    .catch(() => {});
}
