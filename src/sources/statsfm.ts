import {
  DEBUG,
  STATSFM_API_BASE,
  STATSFM_HEADERS,
  STATSFM_USERNAME,
} from "../config.js";
import { getMappedStatsFmTrackId, upsertTrackIdMap } from "../db.js";
import { fetchWithTimeout, parseRetryAfterMs } from "../http.js";

export interface UserStats {
  scrobbles: number;
  totaltracks: number;
  totalartists: number;
  totalalbums: number;
  hoursstreamed: number;
  minutesstreamed: number;
}

export interface StatsFmTrackFields {
  track: string;
  artist: string;
  primaryArtist: string;
  album: string;
  bannerUrl: string | null;
  artistImage: string | null;
  artistSpotifyId: string | null;
  trackId: number | null;
  spotifyId: string | null;
  spotifyIds: string[];
}

export interface RecentStreamResult {
  status: "Now Playing" | "Last Played";
  source: "current" | "recent";
  endTimeMs: number | null;
  info: StatsFmTrackFields;
}

export interface StatsFmTopArtistItem {
  position?: number;
  streams?: number;
  playedMs: number;
  artist: {
    id?: number;
    name: string;
    image?: string;
    genres?: string[];
    externalIds?: {
      spotify?: string[];
    };
  };
}

// ── In-memory caches & 429 cooldown ──────────────────────────────────────────
let _statsFmCooldownUntil = 0;

const _trackStatsCache = new Map<number, { ts: number; count: number }>();
const TRACK_STATS_TTL_MS = 180_000; // 3 minutes

const _spotifyToStatsFmId = new Map<string, number>();

let _recent50Cache: { ts: number; items: any[] } = { ts: 0, items: [] };
const RECENT50_TTL_MS = 45_000;

const _topTracksCache = new Map<string, { ts: number; items: any[] }>();
const TOP_TRACKS_TTL_MS = 300_000; // 5 minutes

export function isStatsFmInCooldown(): boolean {
  return Date.now() < _statsFmCooldownUntil;
}

function handleRateLimit(res: Response, label: string): void {
  if (res.status === 429) {
    const waitMs = parseRetryAfterMs(res, 30);
    _statsFmCooldownUntil = Math.max(_statsFmCooldownUntil, Date.now() + waitMs);
    console.warn(
      `[stats.fm] 429 rate limited on ${label} — cooling down ${(waitMs / 1000).toFixed(1)}s`
    );
  }
}

export function normTitle(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .replace(/\u2019/g, "'")
    .replace(/\u2018/g, "'")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

export function buildRangeQuery(period: string): string {
  if (period === "1month" || period === "30d" || period === "weeks") {
    return "range=weeks";
  }
  if (period === "6month" || period === "180d" || period === "months") {
    return "range=months";
  }
  if (period === "overall" || period === "lifetime") {
    return "range=lifetime";
  }

  const daysMap: Record<string, number> = {
    "7day": 7,
    "3month": 90,
    "12month": 365,
    "365d": 365,
    year: 365,
    years: 365,
  };
  const days = daysMap[period];
  if (days) {
    const nowMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const afterMs = nowMs - days * 86_400_000;
    return `after=${afterMs}&before=${nowMs}`;
  }
  return "range=lifetime";
}

function rememberTrack(track: any): void {
  const tid = track?.id;
  if (typeof tid !== "number" || !Number.isFinite(tid) || tid <= 0) return;
  const spIds = track?.externalIds?.spotify;
  if (!Array.isArray(spIds)) return;

  for (const sid of spIds) {
    if (typeof sid === "string" && sid.trim()) {
      const clean = sid.trim();
      const prev = _spotifyToStatsFmId.get(clean);
      _spotifyToStatsFmId.set(clean, tid);
      if (prev !== tid) {
        // Persist asynchronously so mapping survives restarts (never blocks poll)
        upsertTrackIdMap(clean, tid).catch(() => {});
      }
    }
  }
}

function extractTrackFields(track: any): StatsFmTrackFields {
  rememberTrack(track);

  const artists: any[] = Array.isArray(track?.artists) ? track.artists : [];
  const albums: any[] = Array.isArray(track?.albums) ? track.albums : [];

  const primaryArtist = String(artists[0]?.name ?? "").trim();
  const artistDisplay =
    artists
      .map((a) => String(a?.name ?? "").trim())
      .filter(Boolean)
      .join(", ") || primaryArtist;

  const albumName = String(albums[0]?.name ?? "").trim();
  const albumImage = String(albums[0]?.image ?? "").trim();
  const artistImage = String(artists[0]?.image ?? "").trim();

  const rawSpIds = track?.externalIds?.spotify;
  const spotifyIds: string[] = Array.isArray(rawSpIds)
    ? rawSpIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];

  const rawArtistSpIds = artists[0]?.externalIds?.spotify;
  const artistSpotifyId =
    Array.isArray(rawArtistSpIds) && typeof rawArtistSpIds[0] === "string"
      ? rawArtistSpIds[0].trim() || null
      : null;

  return {
    track: String(track?.name ?? "").trim(),
    artist: artistDisplay,
    primaryArtist,
    album: albumName,
    bannerUrl: albumImage || artistImage || null,
    artistImage: artistImage || null,
    artistSpotifyId,
    trackId: typeof track?.id === "number" ? track.id : null,
    spotifyId: spotifyIds[0] ?? null,
    spotifyIds,
  };
}

export async function getUserStats(
  username = STATSFM_USERNAME
): Promise<UserStats> {
  if (!username) throw new Error("STATSFM_USERNAME is required");
  if (isStatsFmInCooldown()) {
    throw new Error("stats.fm is in 429 cooldown");
  }

  const userEnc = encodeURIComponent(username);
  const url = `${STATSFM_API_BASE}/users/${userEnc}/streams/stats?range=lifetime`;
  const res = await fetchWithTimeout(url, { headers: STATSFM_HEADERS }, 8_000);
  handleRateLimit(res, "streams/stats");
  if (!res.ok) throw new Error(`stats.fm streams/stats HTTP ${res.status}`);

  const data = (await res.json()) as any;
  const items = data?.items;
  if (!items || typeof items !== "object") {
    throw new Error(`stats.fm streams/stats missing 'items'`);
  }

  const card = items.cardinality ?? {};
  const durationMs = Number(items.durationMs ?? 0);

  const stats: UserStats = {
    scrobbles: Math.trunc(Number(items.count ?? 0)),
    totaltracks: Math.trunc(Number(card.tracks ?? 0)),
    totalartists: Math.trunc(Number(card.artists ?? 0)),
    totalalbums: Math.trunc(Number(card.albums ?? 0)),
    hoursstreamed: Math.floor(durationMs / 3_600_000),
    minutesstreamed: Math.floor(durationMs / 60_000),
  };

  if (DEBUG) {
    console.log(
      `[LS] stats.fm lifetime: ${stats.scrobbles.toLocaleString()} streams | ${stats.totaltracks.toLocaleString()} tracks | ${stats.hoursstreamed.toLocaleString()}h`
    );
  }
  return stats;
}

export async function getCurrentStream(
  username = STATSFM_USERNAME
): Promise<{ isPlaying: boolean; info: StatsFmTrackFields } | null> {
  if (!username || isStatsFmInCooldown()) return null;

  const userEnc = encodeURIComponent(username);
  const url = `${STATSFM_API_BASE}/users/${userEnc}/streams/current`;

  try {
    const res = await fetchWithTimeout(url, { headers: STATSFM_HEADERS }, 4_000);
    handleRateLimit(res, "streams/current");
    if (!res.ok) return null;

    const data = (await res.json()) as any;
    const item = data?.item;
    if (!item?.track) return null;

    let isPlaying = item.isPlaying !== undefined ? Boolean(item.isPlaying) : true;
    const progressMs = item.progressMs;
    const durationMs = item.durationMs ?? item.track.durationMs;

    // Stale guard (§4.3): if progressMs >= durationMs, track has finished
    if (
      typeof progressMs === "number" &&
      typeof durationMs === "number" &&
      durationMs > 0 &&
      progressMs >= durationMs
    ) {
      isPlaying = false;
    }

    return { isPlaying, info: extractTrackFields(item.track) };
  } catch {
    return null;
  }
}

export async function getRecentStream(
  username = STATSFM_USERNAME
): Promise<RecentStreamResult> {
  if (!username) throw new Error("STATSFM_USERNAME is required");

  // 1. Check active stream
  const current = await getCurrentStream(username);
  if (current && current.info.track) {
    return {
      status: current.isPlaying ? "Now Playing" : "Last Played",
      source: "current",
      endTimeMs: null,
      info: current.info,
    };
  }

  if (isStatsFmInCooldown()) {
    throw new Error("stats.fm is in 429 cooldown");
  }

  // 2. Fallback to most recent completed stream
  const userEnc = encodeURIComponent(username);
  const url = `${STATSFM_API_BASE}/users/${userEnc}/streams/recent?limit=1`;
  const res = await fetchWithTimeout(url, { headers: STATSFM_HEADERS }, 6_000);
  handleRateLimit(res, "streams/recent");
  if (!res.ok) throw new Error(`stats.fm streams/recent HTTP ${res.status}`);

  const data = (await res.json()) as any;
  const items: any[] = Array.isArray(data?.items) ? data.items : [];
  if (!items[0]?.track) {
    throw new Error(`stats.fm streams/recent returned no tracks for '${username}'`);
  }

  const rawEnd = items[0]?.endTime;
  const parsedEnd = typeof rawEnd === "string" ? Date.parse(rawEnd) : Number(rawEnd);
  const endTimeMs = Number.isFinite(parsedEnd) && parsedEnd > 0 ? parsedEnd : null;

  return {
    status: "Last Played",
    source: "recent",
    endTimeMs,
    info: extractTrackFields(items[0].track),
  };
}

export async function resolveTrackIdFromUserHistory(
  spotifyTrackId: string | null | undefined,
  username = STATSFM_USERNAME
): Promise<number | null> {
  if (!username || !spotifyTrackId) return null;

  // Layer 2a: in-memory map
  const memHit = _spotifyToStatsFmId.get(spotifyTrackId);
  if (memHit) return memHit;

  // Layer 2b: persistent DB track_id_map
  try {
    const dbHit = await getMappedStatsFmTrackId(spotifyTrackId);
    if (dbHit) {
      _spotifyToStatsFmId.set(spotifyTrackId, dbHit);
      return dbHit;
    }
  } catch {
    // non-fatal
  }

  if (isStatsFmInCooldown()) return null;

  const userEnc = encodeURIComponent(username);
  const now = Date.now();

  // Layer 3: scan /users/{u}/streams/recent?limit=50 (cached 45s)
  if (_recent50Cache.items.length === 0 || now - _recent50Cache.ts >= RECENT50_TTL_MS) {
    try {
      const res = await fetchWithTimeout(
        `${STATSFM_API_BASE}/users/${userEnc}/streams/recent?limit=50`,
        { headers: STATSFM_HEADERS },
        5_000
      );
      handleRateLimit(res, "streams/recent?limit=50");
      if (res.ok) {
        const json = (await res.json()) as any;
        const items: any[] = Array.isArray(json?.items) ? json.items : [];
        _recent50Cache = { ts: now, items };
        for (const item of items) {
          if (item?.track) rememberTrack(item.track);
        }
      }
    } catch {
      // ignore
    }
  }

  const afterRecent = _spotifyToStatsFmId.get(spotifyTrackId);
  if (afterRecent) return afterRecent;

  // Layer 4: scan /users/{u}/top/tracks (weeks & months, cached 5m each)
  for (const rng of ["weeks", "months"] as const) {
    if (isStatsFmInCooldown()) break;
    const cached = _topTracksCache.get(rng);
    if (!cached || now - cached.ts >= TOP_TRACKS_TTL_MS) {
      try {
        const res = await fetchWithTimeout(
          `${STATSFM_API_BASE}/users/${userEnc}/top/tracks?range=${rng}`,
          { headers: STATSFM_HEADERS },
          5_000
        );
        handleRateLimit(res, `top/tracks?range=${rng}`);
        if (res.ok) {
          const json = (await res.json()) as any;
          const items: any[] = Array.isArray(json?.items) ? json.items : [];
          _topTracksCache.set(rng, { ts: now, items });
          for (const item of items) {
            if (item?.track) rememberTrack(item.track);
          }
        }
      } catch {
        // ignore
      }
    }

    const afterTop = _spotifyToStatsFmId.get(spotifyTrackId);
    if (afterTop) return afterTop;
  }

  return null;
}

export async function searchTrackId(
  title: string,
  artist = "",
  spotifyTrackId?: string | null,
  username = STATSFM_USERNAME
): Promise<number | null> {
  if (!title || isStatsFmInCooldown()) return null;

  const cleanTitle =
    title
      .replace(/\s*\(.*?\)\s*/g, " ")
      .replace(/\s+-\s+.*$/, "")
      .trim() || title.trim();

  try {
    const url = `${STATSFM_API_BASE}/search?query=${encodeURIComponent(cleanTitle)}&type=tracks`;
    const res = await fetchWithTimeout(url, { headers: STATSFM_HEADERS }, 5_000);
    handleRateLimit(res, "search?type=tracks");
    if (!res.ok) return null;

    const json = (await res.json()) as any;
    const tracks: any[] = Array.isArray(json?.items?.tracks) ? json.items.tracks : [];
    if (tracks.length === 0) return null;

    // 1. Exact Spotify ID match
    if (spotifyTrackId) {
      const spMatch = tracks.find(
        (t) =>
          Array.isArray(t?.externalIds?.spotify) &&
          t.externalIds.spotify.includes(spotifyTrackId)
      );
      if (spMatch?.id) {
        rememberTrack(spMatch);
        return spMatch.id;
      }
    }

    // 2. Title + artist match
    const targetTitleNorm = normTitle(title);
    const cleanTitleNorm = normTitle(cleanTitle);
    const targetArtistNorm = normTitle(artist.split(",")[0] ?? "");

    const candidates = tracks.filter((t) => {
      const tNorm = normTitle(t?.name);
      const titleOk =
        tNorm === targetTitleNorm ||
        tNorm === cleanTitleNorm ||
        (cleanTitleNorm.length > 0 && tNorm.includes(cleanTitleNorm)) ||
        (tNorm.length > 0 && cleanTitleNorm.includes(tNorm));
      if (!titleOk) return false;

      if (!targetArtistNorm) return true;
      const artNorms: string[] = (Array.isArray(t?.artists) ? t.artists : []).map(
        (a: any) => normTitle(a?.name)
      );
      return artNorms.some(
        (a) => a.length > 0 && (a.includes(targetArtistNorm) || targetArtistNorm.includes(a))
      );
    });

    if (candidates.length === 0) return null;

    // If multiple candidates exist, prefer one the user has actually streamed
    if (candidates.length > 1 && username) {
      const userEnc = encodeURIComponent(username);
      for (const c of candidates.slice(0, 3)) {
        if (typeof c?.id !== "number") continue;
        try {
          const sr = await fetchWithTimeout(
            `${STATSFM_API_BASE}/users/${userEnc}/streams/tracks/${c.id}/stats`,
            { headers: STATSFM_HEADERS },
            3_500
          );
          if (sr.ok) {
            const sJson = (await sr.json()) as any;
            const cnt = Number(sJson?.items?.count ?? 0);
            if (cnt > 0) {
              _trackStatsCache.set(c.id, { ts: Date.now(), count: cnt });
              rememberTrack(c);
              return c.id;
            }
          }
        } catch {
          // ignore
        }
      }
    }

    const first = candidates[0];
    if (typeof first?.id === "number") {
      rememberTrack(first);
      return first.id;
    }
    return null;
  } catch {
    return null;
  }
}

export async function getTrackPlayCount(params: {
  username?: string;
  trackId?: number | null;
  title?: string;
  artist?: string;
  spotifyTrackId?: string | null;
  forceRefresh?: boolean;
}): Promise<number> {
  const username = params.username ?? STATSFM_USERNAME;
  if (!username) return 0;

  let trackId = params.trackId ?? null;

  // Layers 2–4: resolve by Spotify Track ID from user history/top tracks
  if (!trackId && params.spotifyTrackId) {
    trackId = await resolveTrackIdFromUserHistory(params.spotifyTrackId, username);
  }

  // Layer 5: global search fallback
  if (!trackId && params.title) {
    trackId = await searchTrackId(
      params.title,
      params.artist ?? "",
      params.spotifyTrackId,
      username
    );
  }

  if (!trackId) return 0;

  if (!params.forceRefresh) {
    const cached = _trackStatsCache.get(trackId);
    if (cached && Date.now() - cached.ts < TRACK_STATS_TTL_MS) {
      return cached.count;
    }
  }

  if (isStatsFmInCooldown()) {
    return _trackStatsCache.get(trackId)?.count ?? 0;
  }

  const userEnc = encodeURIComponent(username);
  const url = `${STATSFM_API_BASE}/users/${userEnc}/streams/tracks/${trackId}/stats`;
  try {
    const res = await fetchWithTimeout(url, { headers: STATSFM_HEADERS }, 5_000);
    handleRateLimit(res, `tracks/${trackId}/stats`);
    if (!res.ok) {
      return _trackStatsCache.get(trackId)?.count ?? 0;
    }
    const json = (await res.json()) as any;
    const count = Math.trunc(Number(json?.items?.count ?? 0));
    _trackStatsCache.set(trackId, { ts: Date.now(), count });
    return count;
  } catch {
    return _trackStatsCache.get(trackId)?.count ?? 0;
  }
}

export async function getTopItems<T = any>(
  kind: "artists" | "tracks" | "albums",
  period = "lifetime",
  limit = 5,
  username = STATSFM_USERNAME
): Promise<T[]> {
  if (!username) throw new Error("STATSFM_USERNAME is required");
  if (isStatsFmInCooldown()) {
    throw new Error("stats.fm is in 429 cooldown");
  }

  const userEnc = encodeURIComponent(username);
  const rangeQuery = buildRangeQuery(period);
  const url = `${STATSFM_API_BASE}/users/${userEnc}/top/${kind}?${rangeQuery}`;

  const res = await fetchWithTimeout(url, { headers: STATSFM_HEADERS }, 8_000);
  handleRateLimit(res, `top/${kind}`);
  if (!res.ok) throw new Error(`stats.fm top/${kind} HTTP ${res.status}`);

  const data = (await res.json()) as any;
  if (!Array.isArray(data?.items)) {
    throw new Error(`stats.fm top/${kind} missing 'items'`);
  }
  return data.items.slice(0, limit) as T[];
}
