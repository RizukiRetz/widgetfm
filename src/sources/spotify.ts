import {
  SPOTIFY_CLIENT_ID,
  SPOTIFY_CLIENT_SECRET,
  SPOTIFY_REFRESH_TOKEN,
} from "../config.js";
import { fetchWithTimeout, parseRetryAfterMs } from "../http.js";

export interface SpotifyTrackData {
  song: string | null;
  artist: string | null;
  album: string | null;
  artUrl: string | null;
  trackId: string | null;
  artistId: string | null;
}

export interface SpotifyCurrentlyPlaying extends SpotifyTrackData {
  isPlaying: boolean;
  progressMs: number | null;
  timestampMs: number | null;
}

interface TokenCache {
  accessToken: string | null;
  expiresAtMs: number;
}

const _ccCache: TokenCache = { accessToken: null, expiresAtMs: 0 };
const _userCache: TokenCache = { accessToken: null, expiresAtMs: 0 };
let _spotifyCooldownUntil = 0;

export const isSpotifySearchAvailable = Boolean(
  SPOTIFY_CLIENT_ID && SPOTIFY_CLIENT_SECRET
);
export const isSpotifyUserAvailable = Boolean(
  SPOTIFY_CLIENT_ID && SPOTIFY_CLIENT_SECRET && SPOTIFY_REFRESH_TOKEN
);

function isInCooldown(): boolean {
  return Date.now() < _spotifyCooldownUntil;
}

function handleRateLimit(res: Response, label: string): void {
  if (res.status === 429) {
    const waitMs = parseRetryAfterMs(res, 30);
    _spotifyCooldownUntil = Math.max(_spotifyCooldownUntil, Date.now() + waitMs);
    console.warn(
      `[Spotify] 429 rate limited on ${label} — circuit breaker ${(waitMs / 1000).toFixed(1)}s`
    );
  }
}

function bestImage(images: any[] | undefined): string | null {
  if (!Array.isArray(images) || images.length === 0) return null;
  let best = images[0];
  let bestArea = Number(best?.height ?? 0) * Number(best?.width ?? 0);
  for (const img of images.slice(1)) {
    const area = Number(img?.height ?? 0) * Number(img?.width ?? 0);
    if (area > bestArea) {
      best = img;
      bestArea = area;
    }
  }
  return typeof best?.url === "string" && best.url ? best.url : null;
}

/**
 * Client Credentials access token (refreshed 60s before expiry).
 * Never throws (E9): returns null on failure so poll degrades gracefully.
 */
async function getCcToken(): Promise<string | null> {
  if (!isSpotifySearchAvailable || isInCooldown()) return null;

  const now = Date.now();
  if (_ccCache.accessToken && now < _ccCache.expiresAtMs - 60_000) {
    return _ccCache.accessToken;
  }

  const basic = Buffer.from(
    `${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`
  ).toString("base64");

  try {
    const res = await fetchWithTimeout(
      "https://accounts.spotify.com/api/token",
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      },
      6_000
    );
    handleRateLimit(res, "cc-token");
    if (!res.ok) {
      console.warn(`[Spotify] CC token error HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as any;
    _ccCache.accessToken = data.access_token ?? null;
    _ccCache.expiresAtMs = now + Number(data.expires_in ?? 3600) * 1_000;
    return _ccCache.accessToken;
  } catch (err) {
    console.warn(`[Spotify] CC token refresh failed: ${(err as Error)?.message ?? err}`);
    return null;
  }
}

/**
 * User OAuth access token via refresh_token (refreshed 60s before expiry).
 * Never throws (E9): returns null on failure so poll degrades gracefully.
 */
async function getUserToken(): Promise<string | null> {
  if (!isSpotifyUserAvailable || isInCooldown()) return null;

  const now = Date.now();
  if (_userCache.accessToken && now < _userCache.expiresAtMs - 60_000) {
    return _userCache.accessToken;
  }

  const basic = Buffer.from(
    `${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`
  ).toString("base64");

  try {
    const res = await fetchWithTimeout(
      "https://accounts.spotify.com/api/token",
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: SPOTIFY_REFRESH_TOKEN,
        }),
      },
      6_000
    );
    handleRateLimit(res, "user-token");
    if (!res.ok) {
      console.warn(`[Spotify] User token error HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as any;
    _userCache.accessToken = data.access_token ?? null;
    _userCache.expiresAtMs = now + Number(data.expires_in ?? 3600) * 1_000;
    return _userCache.accessToken;
  } catch (err) {
    console.warn(`[Spotify] User token refresh failed: ${(err as Error)?.message ?? err}`);
    return null;
  }
}

export async function getCurrentlyPlaying(): Promise<SpotifyCurrentlyPlaying> {
  const empty: SpotifyCurrentlyPlaying = {
    isPlaying: false,
    progressMs: null,
    timestampMs: null,
    song: null,
    artist: null,
    album: null,
    artUrl: null,
    trackId: null,
    artistId: null,
  };
  if (!isSpotifyUserAvailable || isInCooldown()) return empty;

  let token = await getUserToken();
  if (!token) return empty;

  const call = (tok: string) =>
    fetchWithTimeout(
      "https://api.spotify.com/v1/me/player/currently-playing",
      { headers: { Authorization: `Bearer ${tok}` } },
      5_000
    );

  try {
    let res = await call(token);
    if (res.status === 401) {
      _userCache.accessToken = null;
      _userCache.expiresAtMs = 0;
      token = await getUserToken();
      if (!token) return empty;
      res = await call(token);
    }

    handleRateLimit(res, "currently-playing");
    if (res.status === 204 || !res.ok) return empty;

    const data = (await res.json()) as any;
    const item = data?.item;
    if (!item) return empty;

    const artists = Array.isArray(item.artists)
      ? item.artists
          .map((a: any) => String(a?.name ?? "").trim())
          .filter(Boolean)
          .join(", ")
      : "";

    const artistId =
      Array.isArray(item.artists) && typeof item.artists[0]?.id === "string"
        ? item.artists[0].id.trim() || null
        : null;

    return {
      isPlaying: Boolean(data.is_playing),
      progressMs: typeof data.progress_ms === "number" ? data.progress_ms : null,
      timestampMs: typeof data.timestamp === "number" ? data.timestamp : null,
      song: String(item.name ?? "").trim() || null,
      artist: artists || null,
      album: String(item.album?.name ?? "").trim() || null,
      artUrl: bestImage(item.album?.images),
      trackId: String(item.id ?? "").trim() || null,
      artistId,
    };
  } catch (err) {
    console.warn(`[Spotify] currently-playing error: ${(err as Error)?.message ?? err}`);
    return empty;
  }
}

export async function getRecentlyPlayed(): Promise<SpotifyTrackData | null> {
  if (!isSpotifyUserAvailable || isInCooldown()) return null;

  let token = await getUserToken();
  if (!token) return null;

  const call = (tok: string) =>
    fetchWithTimeout(
      "https://api.spotify.com/v1/me/player/recently-played?limit=1",
      { headers: { Authorization: `Bearer ${tok}` } },
      5_000
    );

  try {
    let res = await call(token);
    if (res.status === 401) {
      _userCache.accessToken = null;
      _userCache.expiresAtMs = 0;
      token = await getUserToken();
      if (!token) return null;
      res = await call(token);
    }

    handleRateLimit(res, "recently-played");
    if (!res.ok) return null;

    const data = (await res.json()) as any;
    const track = data?.items?.[0]?.track;
    if (!track) return null;

    const artists = Array.isArray(track.artists)
      ? track.artists
          .map((a: any) => String(a?.name ?? "").trim())
          .filter(Boolean)
          .join(", ")
      : "";

    const artistId =
      Array.isArray(track.artists) && typeof track.artists[0]?.id === "string"
        ? track.artists[0].id.trim() || null
        : null;

    return {
      song: String(track.name ?? "").trim() || null,
      artist: artists || null,
      album: String(track.album?.name ?? "").trim() || null,
      artUrl: bestImage(track.album?.images),
      trackId: String(track.id ?? "").trim() || null,
      artistId,
    };
  } catch (err) {
    console.warn(`[Spotify] recently-played error: ${(err as Error)?.message ?? err}`);
    return null;
  }
}

/**
 * Fetch exact track metadata (song, exact Spotify artist order, album, 640×640 cover art,
 * primary artist ID) directly by Spotify Track ID via Client Credentials.
 * Prevents wrong single/album cover art and reversed collab artist order when falling back
 * to stats.fm during Last Played.
 */
export async function getTrackById(
  spotifyTrackId: string,
  timeoutMs = 4_000
): Promise<SpotifyTrackData | null> {
  if (!isSpotifySearchAvailable || isInCooldown() || !spotifyTrackId) return null;

  let token = await getCcToken();
  if (!token) return null;

  const call = (tok: string) =>
    fetchWithTimeout(
      `https://api.spotify.com/v1/tracks/${encodeURIComponent(spotifyTrackId)}`,
      { headers: { Authorization: `Bearer ${tok}` } },
      timeoutMs
    );

  try {
    let res = await call(token);
    if (res.status === 401) {
      _ccCache.accessToken = null;
      _ccCache.expiresAtMs = 0;
      token = await getCcToken();
      if (!token) return null;
      res = await call(token);
    }
    handleRateLimit(res, "tracks/by-id");
    if (!res.ok) return null;

    const track = (await res.json()) as any;
    if (!track?.name) return null;

    const artists = Array.isArray(track.artists)
      ? track.artists
          .map((a: any) => String(a?.name ?? "").trim())
          .filter(Boolean)
          .join(", ")
      : "";

    const artistId =
      Array.isArray(track.artists) && typeof track.artists[0]?.id === "string"
        ? track.artists[0].id.trim() || null
        : null;

    return {
      song: String(track.name ?? "").trim() || null,
      artist: artists || null,
      album: String(track.album?.name ?? "").trim() || null,
      artUrl: bestImage(track.album?.images),
      trackId: String(track.id ?? spotifyTrackId).trim() || null,
      artistId,
    };
  } catch (err) {
    console.warn(`[Spotify] tracks/by-id error: ${(err as Error)?.message ?? err}`);
    return null;
  }
}

export async function searchTrackAlbumArt(
  track: string,
  artist: string
): Promise<string | null> {
  if (!isSpotifySearchAvailable || isInCooldown() || !track) return null;

  let token = await getCcToken();
  if (!token) return null;

  const query = `track:${track} artist:${artist}`;
  const call = (tok: string) =>
    fetchWithTimeout(
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=1`,
      { headers: { Authorization: `Bearer ${tok}` } },
      5_000
    );

  try {
    let res = await call(token);
    if (res.status === 401) {
      _ccCache.accessToken = null;
      _ccCache.expiresAtMs = 0;
      token = await getCcToken();
      if (!token) return null;
      res = await call(token);
    }
    handleRateLimit(res, "search/track");
    if (!res.ok) return null;

    const data = (await res.json()) as any;
    const items = data?.tracks?.items;
    if (!Array.isArray(items) || items.length === 0) return null;

    return bestImage(items[0]?.album?.images);
  } catch (err) {
    console.warn(`[Spotify] track search error: ${(err as Error)?.message ?? err}`);
    return null;
  }
}

/**
 * Fetch exact artist profile image (640×640 HD) directly by Spotify Artist ID.
 * Zero homonym ambiguity (unlike name-based search).
 */
export async function getArtistImageById(
  spotifyArtistId: string,
  timeoutMs = 2_500
): Promise<string | null> {
  if (!isSpotifySearchAvailable || isInCooldown() || !spotifyArtistId) return null;

  const token = await getCcToken();
  if (!token) return null;

  try {
    const res = await fetchWithTimeout(
      `https://api.spotify.com/v1/artists/${encodeURIComponent(spotifyArtistId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
      timeoutMs
    );
    handleRateLimit(res, "artists/by-id");
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    return bestImage(data?.images);
  } catch {
    return null;
  }
}

/**
 * Resolve exact primary artist image via Spotify Track ID:
 *   GET /v1/tracks/{trackId} → artists[0].id → GET /v1/artists/{artistId}
 * Guarantees the exact artist even when only Lanyard's spotify.track_id is known.
 */
export async function getArtistImageByTrackId(
  spotifyTrackId: string,
  timeoutMs = 2_500
): Promise<string | null> {
  if (!isSpotifySearchAvailable || isInCooldown() || !spotifyTrackId) return null;

  const token = await getCcToken();
  if (!token) return null;

  try {
    const res = await fetchWithTimeout(
      `https://api.spotify.com/v1/tracks/${encodeURIComponent(spotifyTrackId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
      timeoutMs
    );
    handleRateLimit(res, "tracks/by-id");
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    const artistId =
      Array.isArray(data?.artists) && typeof data.artists[0]?.id === "string"
        ? data.artists[0].id.trim()
        : "";
    if (!artistId) return null;
    return getArtistImageById(artistId, timeoutMs);
  } catch {
    return null;
  }
}

/**
 * Search Spotify for an artist profile image by name (strict exact name match ONLY).
 * Refuses partial/similar matches (e.g. "Halilintar Morgen" for "morgen").
 */
export async function searchArtistImage(
  artistName: string,
  timeoutMs = 2_500
): Promise<string | null> {
  if (!isSpotifySearchAvailable || isInCooldown() || !artistName) return null;

  const token = await getCcToken();
  if (!token) return null;

  const query = `artist:${artistName}`;
  try {
    const res = await fetchWithTimeout(
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=artist&limit=5`,
      { headers: { Authorization: `Bearer ${token}` } },
      timeoutMs
    );
    handleRateLimit(res, "search/artist");
    if (!res.ok) return null;

    const data = (await res.json()) as any;
    const items: any[] = Array.isArray(data?.artists?.items) ? data.artists.items : [];
    if (items.length === 0) return null;

    // Strict exact case-insensitive name match only — never pick a homonym/partial match
    const targetLower = artistName.trim().toLowerCase();
    const exact = items.find(
      (a) => String(a?.name ?? "").trim().toLowerCase() === targetLower
    );
    return exact ? bestImage(exact.images) : null;
  } catch {
    return null;
  }
}
