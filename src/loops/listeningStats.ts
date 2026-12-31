import {
  ARTIST_IMAGE_ENABLED,
  AUDIODB_FALLBACK_URL,
  DEBUG,
  LS_APPLICATION_ID,
  LS_BOT_TOKEN,
  LS_FAST_INTERVAL_MS,
  LS_MINI_SLOT,
  LS_PERIOD_LABELS,
  LS_SLOTS,
  LS_SLOW_INTERVAL_MS,
  LS_TYPE_LABELS,
  type StatSlotPeriod,
  type StatSlotType,
  USER_ID,
} from "../config.js";
import {
  DiscordWidgetPatcher,
  type DiscordDynamicField,
} from "../discord.js";
import { sleep } from "../http.js";
import {
  fetchAndStorePool,
  getCachedPoolFast,
  pickWorkingUrl,
  warmUrl,
} from "../imagePool.js";
import { formatNpCount, stripExplicit } from "../npcount.js";
import { getLanyardPresence } from "../sources/lanyard.js";
import {
  getLastFmTrackPlayCount,
  isLastFmPlayCountAvailable,
} from "../sources/lastfm.js";
import {
  getCurrentlyPlaying,
  getRecentlyPlayed,
  getTrackById,
  isSpotifySearchAvailable,
  isSpotifyUserAvailable,
  searchTrackAlbumArt,
  type SpotifyCurrentlyPlaying,
} from "../sources/spotify.js";
import {
  getRecentStream,
  getTopItems,
  getTrackPlayCount,
  getUserStats,
  normTitle,
  type RecentStreamResult,
  type StatsFmTrackFields,
  type UserStats,
} from "../sources/statsfm.js";
import {
  clearBannerMiniOverride,
  getBannerMiniOverride,
  markBannerMiniOverrideApplied,
  normalizeArtistKey,
  type BannerMiniOverride,
} from "../db.js";

/** Wake-up check interval (5s) inside the 20s poll sleep for responsive manual bannermini patches. */
const OVERRIDE_POLL_STEP_MS = 5_000;

export function buildTrackLockKey(artist: string, track: string): string {
  return `${normalizeArtistKey(artist)}::${normTitle(track)}`;
}

export type OverrideResolution =
  | { action: "none" }
  | {
      action: "apply_new";
      imageUrl: string;
      trackKey: string;
      trackLabel: string;
      updatedAt: number;
    }
  | { action: "keep"; imageUrl: string; updatedAt: number; needsAck: boolean }
  | { action: "expire"; updatedAt: number };

/**
 * Pure decision helper for manual `bannermini` overrides written by Local Web Admin:
 *  - Pending (`lockedTrackKey === null`) → apply immediately & lock to current song.
 *  - Locked to same song (Now Playing, Playing on Repeat, or Last Played) → keep pinned image.
 *  - Song changed → expire override & return to automatic artist image pool selection.
 */
export function resolveBannerMiniOverride(
  override: BannerMiniOverride | null,
  currentTrackKey: string,
  currentTrackLabel: string
): OverrideResolution {
  if (!override || !override.imageUrl) {
    return { action: "none" };
  }
  if (!override.lockedTrackKey) {
    return {
      action: "apply_new",
      imageUrl: override.imageUrl,
      trackKey: currentTrackKey,
      trackLabel: currentTrackLabel,
      updatedAt: override.updatedAt,
    };
  }
  if (override.lockedTrackKey === currentTrackKey) {
    return {
      action: "keep",
      imageUrl: override.imageUrl,
      updatedAt: override.updatedAt,
      needsAck: override.appliedAt === null,
    };
  }
  return {
    action: "expire",
    updatedAt: override.updatedAt,
  };
}

/** Clock-skew margin (5s) when comparing stats.fm recent endTime against lastLiveTrack.seenAtMs. */
export const STALE_RECENT_CLOCK_MARGIN_MS = 5_000;
/** Minimum playback progress (30s) before a paused Spotify track overrides an older completed recent stream. */
export const PAUSED_TRACK_MIN_PROGRESS_MS = 30_000;

export interface LiveTrackSnapshot {
  url: string | null;
  album: string | null;
  song: string;
  artist: string | null;
  spId: string | null;
  artistId: string | null;
  seenAtMs: number;
}

export function snapshotMatchesTrack(
  snap: Pick<LiveTrackSnapshot, "spId" | "song">,
  spotifyTrackId: string | null | undefined,
  title: string | null | undefined
): boolean {
  if (snap.spId && spotifyTrackId && snap.spId === spotifyTrackId) return true;
  return Boolean(title && normTitle(snap.song) === normTitle(title));
}

export function snapshotMatchesSf(
  snap: Pick<LiveTrackSnapshot, "spId" | "song">,
  sf: Pick<StatsFmTrackFields, "spotifyIds" | "track">
): boolean {
  if (snap.spId && sf.spotifyIds.includes(snap.spId)) return true;
  return normTitle(snap.song) === normTitle(sf.track);
}

/**
 * Decide whether `lastLiveTrack` should be retained during `Last Played`:
 *  - `"match"`        → stats.fm reports the exact same track (keeps live artwork & artist order).
 *  - `"older_recent"` → stats.fm `/streams/current` expired during a long pause and fell back to an
 *                       earlier completed stream whose `endTimeMs` predates `lastLiveTrack.seenAtMs`.
 *  - `"release"`      → a newer track is active or completed after `lastLiveTrack`.
 */
export function shouldRetainLastLiveTrack(
  lastLive: LiveTrackSnapshot,
  recent: Pick<RecentStreamResult, "source" | "endTimeMs" | "info">
): "match" | "older_recent" | "release" {
  if (snapshotMatchesSf(lastLive, recent.info)) {
    return "match";
  }
  if (
    recent.source === "recent" &&
    recent.endTimeMs !== null &&
    recent.endTimeMs < lastLive.seenAtMs - STALE_RECENT_CLOCK_MARGIN_MS
  ) {
    return "older_recent";
  }
  return "release";
}

/**
 * Decide whether a paused track from Spotify `/me/player/currently-playing` should be used
 * as the `Last Played` track (e.g. cold start while paused at 3:41/3:43 before completion).
 */
export function shouldUsePausedSpotifyTrack(
  sp: SpotifyCurrentlyPlaying,
  recent: Pick<RecentStreamResult, "source" | "endTimeMs" | "info">
): boolean {
  if (!sp.song || sp.isPlaying) return false;
  const matchesSf =
    Boolean(sp.trackId && recent.info.spotifyIds.includes(sp.trackId)) ||
    normTitle(sp.song) === normTitle(recent.info.track);
  if (matchesSf) return true;

  if (recent.source !== "recent") return false;
  if ((sp.progressMs ?? 0) < PAUSED_TRACK_MIN_PROGRESS_MS) return false;
  if (
    recent.endTimeMs !== null &&
    sp.timestampMs !== null &&
    sp.timestampMs < recent.endTimeMs
  ) {
    return false;
  }
  return true;
}

/** Shared live artist state read by Top Artists loop to avoid bannermini duplicates. */
export const sharedLsState: {
  artistName: string | null;
  bannerMiniUrl: string | null;
} = {
  artistName: null,
  bannerMiniUrl: null,
};

interface ResolvedSlowStats {
  values: string[];
  labels: string[];
  lsmini: string;
}

async function resolveStatSlot(
  type: StatSlotType,
  period: StatSlotPeriod,
  userInfo: UserStats
): Promise<{ val: string; label: string }> {
  const baseLabel = LS_TYPE_LABELS[type] ?? type;
  const periodLabel = LS_PERIOD_LABELS[period] ?? period;

  if (
    type === "scrobbles" ||
    type === "totalalbums" ||
    type === "totalartists" ||
    type === "totaltracks" ||
    type === "hoursstreamed" ||
    type === "minutesstreamed"
  ) {
    const count = userInfo[type];
    return {
      val: Number.isFinite(count) ? count.toLocaleString("en-US") : "—",
      label: baseLabel,
    };
  }

  const kindMap: Record<
    "topartist" | "toptrack" | "topalbum",
    { kind: "artists" | "tracks" | "albums"; key: "artist" | "track" | "album" }
  > = {
    topartist: { kind: "artists", key: "artist" },
    toptrack: { kind: "tracks", key: "track" },
    topalbum: { kind: "albums", key: "album" },
  };

  const entry = kindMap[type];
  const label = `${baseLabel} (${periodLabel})`;
  try {
    const items = await getTopItems<any>(entry.kind, period, 1);
    const name = items[0]?.[entry.key]?.name;
    return { val: typeof name === "string" && name ? name : "—", label };
  } catch (err) {
    console.warn(`[LS] getTopStat error (${type}/${period}): ${(err as Error)?.message ?? err}`);
    return { val: "—", label };
  }
}

async function fetchSlowStats(): Promise<ResolvedSlowStats> {
  const ui = await getUserStats();

  const allSlots = [...LS_SLOTS, LS_MINI_SLOT];
  const deduped = new Map<string, { val: string; label: string }>();

  for (const slot of allSlots) {
    const k = `${slot.type}:${slot.period}`;
    if (!deduped.has(k)) {
      deduped.set(k, await resolveStatSlot(slot.type, slot.period, ui));
    }
  }

  const values: string[] = [];
  const labels: string[] = [];
  for (const slot of LS_SLOTS) {
    const res = deduped.get(`${slot.type}:${slot.period}`)!;
    values.push(res.val);
    labels.push(res.label);
  }

  const mini = deduped.get(`${LS_MINI_SLOT.type}:${LS_MINI_SLOT.period}`)!;
  const lsmini =
    LS_MINI_SLOT.type === "topartist" ||
    LS_MINI_SLOT.type === "toptrack" ||
    LS_MINI_SLOT.type === "topalbum"
      ? `${mini.label}: ${mini.val}`
      : `${mini.val} ${mini.label}`;

  if (DEBUG) console.log("[LS] Slow data refreshed");
  return { values, labels, lsmini };
}

function buildListeningStatsDynamic(params: {
  nowPlaying: "Now Playing" | "Last Played";
  bannerWidgetTop: string | null;
  displayTrack: string;
  displayArtist: string;
  npCount: string;
  slow: ResolvedSlowStats;
  bannerMiniUrl: string | null;
}): { dynamic: DiscordDynamicField[]; fingerprint: string } {
  const dynamic: DiscordDynamicField[] = [];
  if (params.bannerWidgetTop) {
    dynamic.push({
      type: 3,
      name: "bannerwidgettop",
      value: { url: params.bannerWidgetTop },
    });
  }

  dynamic.push(
    { type: 1, name: "nowplaying", value: params.nowPlaying },
    { type: 1, name: "nptrack", value: params.displayTrack },
    { type: 1, name: "npartist", value: params.displayArtist },
    { type: 1, name: "npcount", value: params.npCount },
    { type: 1, name: "lsstat1", value: params.slow.values[0] ?? "—" },
    { type: 1, name: "lsstat2", value: params.slow.values[1] ?? "—" },
    { type: 1, name: "lsstat3", value: params.slow.values[2] ?? "—" },
    { type: 1, name: "lsstat4", value: params.slow.values[3] ?? "—" },
    { type: 1, name: "lsstat5", value: params.slow.values[4] ?? "—" },
    { type: 1, name: "lsstat6", value: params.slow.values[5] ?? "—" },
    { type: 1, name: "lslabel1", value: params.slow.labels[0] ?? "" },
    { type: 1, name: "lslabel2", value: params.slow.labels[1] ?? "" },
    { type: 1, name: "lslabel3", value: params.slow.labels[2] ?? "" },
    { type: 1, name: "lslabel4", value: params.slow.labels[3] ?? "" },
    { type: 1, name: "lslabel5", value: params.slow.labels[4] ?? "" },
    { type: 1, name: "lslabel6", value: params.slow.labels[5] ?? "" },
    { type: 1, name: "lsmini", value: params.slow.lsmini }
  );

  if (params.bannerMiniUrl) {
    dynamic.push({
      type: 3,
      name: "bannermini",
      value: { url: params.bannerMiniUrl },
    });
  }

  // E7: fingerprint covers EVERY field including counts & stat labels
  const fingerprint = JSON.stringify(dynamic);
  return { dynamic, fingerprint };
}

export async function runListeningStatsLoop(signal: AbortSignal): Promise<void> {
  const patcher = new DiscordWidgetPatcher({
    appId: LS_APPLICATION_ID,
    botToken: LS_BOT_TOKEN,
    userId: USER_ID,
    label: "LS",
  });

  let cachedSlow: ResolvedSlowStats | null = null;
  let lastSlowFetch = 0;

  let prevArtistKey = "";
  let prevTrack = "";
  let cachedPool: string[] = [];
  let bannerMiniUrl: string | null = null;
  let activeOverrideUpdatedAt: number | null = null;

  let prevNpCountKey = "";
  let cachedNpCount = "";
  let cachedNpCountVal = -1;
  let lastNpCountFetch = 0;
  let prevLiveStartTs: number | null = null;

  let prevArtKey = "";
  let prevLiveUrl: string | null = null;
  let spotifyLpFetched = false;
  let lastLiveTrack: LiveTrackSnapshot | null = null;
  type CachedLpTrack = {
    url: string | null;
    album: string | null;
    song: string | null;
    artist: string | null;
    spId: string | null;
    artistId: string | null;
  };
  let cachedLp: CachedLpTrack | null = null;

  let prevSearchKey = "";
  let searchFetched = false;
  let cachedSpotifyArt: string | null = null;

  // Tracks active song identity so late background image scrapes only PATCH if still current (E6)
  let activeDisplayKey = "";
  let lastSnapshot: {
    nowPlaying: "Now Playing" | "Last Played";
    bannerWidgetTop: string | null;
    displayTrack: string;
    displayArtist: string;
    npCount: string;
    slow: ResolvedSlowStats;
  } | null = null;

  console.log("[LS] Loop started");

  while (!signal.aborted) {
    try {
      const now = Date.now();

      // 1. Slow lifetime & top stats (every 60s)
      if (!cachedSlow || now - lastSlowFetch >= LS_SLOW_INTERVAL_MS) {
        cachedSlow = await fetchSlowStats();
        lastSlowFetch = now;
      }

      // 2. Fast data: stats.fm v2 basis
      const recent = await getRecentStream();
      let nowPlaying: "Now Playing" | "Last Played" = recent.status;
      const sf = recent.info;

      const artKey = `${sf.trackId ?? sf.track}::${sf.artist}::${
        recent.source === "recent" ? (recent.endTimeMs ?? "") : "current"
      }`;
      if (artKey !== prevArtKey) {
        spotifyLpFetched = false;
        cachedLp = null;
        prevArtKey = artKey;
        if (DEBUG) console.log(`[LS] Art cache cleared: ${sf.track}`);
      }

      // 3. Live override: Lanyard (every poll) + Spotify currently-playing verification
      let live: {
        url: string | null;
        album: string | null;
        song: string;
        artist: string | null;
        spId: string | null;
        artistId: string | null;
        startTs: number | null;
      } | null = null;
      let checkedSpotifyCurrentThisPoll = false;
      let spotifyPausedThisPoll: SpotifyCurrentlyPlaying | null = null;

      if (USER_ID) {
        const lan = await getLanyardPresence(USER_ID);
        if (lan?.song) {
          nowPlaying = "Now Playing";
          live = {
            url: lan.artUrl,
            album: lan.album,
            song: lan.song,
            artist: lan.artist,
            spId: lan.trackId,
            artistId: null,
            startTs: lan.startTs,
          };
          if (lan.artUrl && lan.artUrl !== prevLiveUrl) {
            console.log("[LS] bannerwidgettop: Lanyard");
          }
        }
      }

      if (!live && nowPlaying === "Now Playing" && isSpotifyUserAvailable) {
        checkedSpotifyCurrentThisPoll = true;
        const sp = await getCurrentlyPlaying();
        if (sp.isPlaying && sp.song) {
          nowPlaying = "Now Playing";
          live = {
            url: sp.artUrl,
            album: sp.album,
            song: sp.song,
            artist: sp.artist,
            spId: sp.trackId,
            artistId: sp.artistId,
            startTs: null,
          };
          if (sp.artUrl && sp.artUrl !== prevLiveUrl) {
            console.log(`[LS] Now Playing: Spotify → ${sp.song}`);
          }
        } else {
          nowPlaying = "Last Played";
          if (sp.song) {
            spotifyPausedThisPoll = sp;
            if (!lastLiveTrack || !snapshotMatchesTrack(lastLiveTrack, sp.trackId, sp.song)) {
              lastLiveTrack = {
                url: sp.artUrl,
                album: sp.album,
                song: sp.song,
                artist: sp.artist,
                spId: sp.trackId,
                artistId: sp.artistId,
                seenAtMs: Math.min(now, sp.timestampMs ?? now),
              };
            } else if (!lastLiveTrack.artistId && sp.artistId) {
              lastLiveTrack.artistId = sp.artistId;
            }
          }
          console.log(
            USER_ID
              ? "[LS] Now Playing → Last Played (Lanyard + Spotify inactive)"
              : "[LS] Now Playing → Last Played (Spotify inactive)"
          );
        }
      }

      if (live?.song) {
        lastLiveTrack = {
          url: live.url,
          album: live.album,
          song: live.song,
          artist: live.artist,
          spId: live.spId,
          artistId: live.artistId,
          seenAtMs: now,
        };
      }

      // 4. Last Played metadata override (prevents artwork changes, reversed collab artists,
      //    and reverting to an older completed track when a paused song's /streams/current expires):
      //    4a. Retain exact Lanyard/Spotify snapshot while sf matches or is an older completed recent stream
      //    4b. Spotify /me/player/currently-playing (cold-start paused track) & /recently-played
      //    4c. Spotify GET /v1/tracks/{sf.spotifyId} (exact release on cold start)
      if (nowPlaying === "Last Played" && !live && !cachedLp && lastLiveTrack) {
        const decision = shouldRetainLastLiveTrack(lastLiveTrack, recent);
        if (decision === "match" || decision === "older_recent") {
          cachedLp = {
            url: lastLiveTrack.url,
            album: lastLiveTrack.album,
            song: lastLiveTrack.song,
            artist: lastLiveTrack.artist,
            spId: lastLiveTrack.spId,
            artistId: lastLiveTrack.artistId,
          };
          spotifyLpFetched = true;
          console.log(
            decision === "match"
              ? `[LS] Last Played: retained live metadata → ${cachedLp.song} — ${cachedLp.artist ?? sf.artist}`
              : `[LS] Last Played: keeping paused/live track '${cachedLp.song}' (ignoring older stats.fm recent '${sf.track}')`
          );
        } else if (recent.source === "recent" && recent.endTimeMs !== null) {
          // A newer completed stream has arrived after lastLiveTrack — release retention
          lastLiveTrack = null;
        }
      }

      if (nowPlaying === "Last Played" && !live && !spotifyLpFetched) {
        spotifyLpFetched = true;
        if (isSpotifyUserAvailable) {
          const spCur = checkedSpotifyCurrentThisPoll
            ? spotifyPausedThisPoll
            : await getCurrentlyPlaying();
          if (spCur?.isPlaying && spCur.song) {
            nowPlaying = "Now Playing";
            spotifyLpFetched = false;
            live = {
              url: spCur.artUrl,
              album: spCur.album,
              song: spCur.song,
              artist: spCur.artist,
              spId: spCur.trackId,
              artistId: spCur.artistId,
              startTs: null,
            };
            lastLiveTrack = {
              url: live.url,
              album: live.album,
              song: live.song,
              artist: live.artist,
              spId: live.spId,
              artistId: live.artistId,
              seenAtMs: now,
            };
            if (spCur.artUrl && spCur.artUrl !== prevLiveUrl) {
              console.log(`[LS] Now Playing: Spotify → ${spCur.song}`);
            }
          } else if (spCur && shouldUsePausedSpotifyTrack(spCur, recent)) {
            cachedLp = {
              url: spCur.artUrl,
              album: spCur.album,
              song: spCur.song,
              artist: spCur.artist,
              spId: spCur.trackId,
              artistId: spCur.artistId,
            };
            if (!lastLiveTrack || !snapshotMatchesTrack(lastLiveTrack, spCur.trackId, spCur.song)) {
              lastLiveTrack = {
                url: spCur.artUrl,
                album: spCur.album,
                song: spCur.song!,
                artist: spCur.artist,
                spId: spCur.trackId,
                artistId: spCur.artistId,
                seenAtMs: Math.min(now, spCur.timestampMs ?? now),
              };
            }
            console.log(
              `[LS] Last Played: Spotify paused track → ${spCur.song} — ${spCur.artist ?? sf.artist}`
            );
          }

          if (!cachedLp && !live) {
            const spLp = await getRecentlyPlayed();
            if (spLp?.song) {
              const matchesId = Boolean(
                spLp.trackId && sf.spotifyIds.includes(spLp.trackId)
              );
              const matchesTitle = normTitle(spLp.song) === normTitle(sf.track);
              if (matchesId || matchesTitle) {
                cachedLp = {
                  url: spLp.artUrl,
                  album: spLp.album,
                  song: spLp.song,
                  artist: spLp.artist,
                  spId: spLp.trackId,
                  artistId: spLp.artistId,
                };
                console.log(
                  `[LS] Last Played: Spotify recently-played → ${spLp.song} — ${spLp.artist ?? sf.artist}`
                );
              } else if (DEBUG) {
                console.log(
                  `[LS] Spotify recently-played mismatch ('${spLp.song}' != '${sf.track}'), skipped`
                );
              }
            }
          }
        }

        if (!cachedLp && !live && sf.spotifyId && isSpotifySearchAvailable) {
          const spById = await getTrackById(sf.spotifyId);
          if (spById?.song) {
            cachedLp = {
              url: spById.artUrl,
              album: spById.album,
              song: spById.song,
              artist: spById.artist,
              spId: spById.trackId,
              artistId: spById.artistId,
            };
            console.log(
              `[LS] Last Played: Spotify track-by-id → ${spById.song} — ${spById.artist ?? sf.artist}`
            );
          }
        }
      }

      // If stats.fm /streams/current is showing a paused track (e.g. cold start while paused),
      // snapshot it once without advancing seenAtMs so it won't revert when /streams/current expires.
      if (
        recent.source === "current" &&
        !live &&
        sf.track &&
        (!lastLiveTrack || !snapshotMatchesSf(lastLiveTrack, sf))
      ) {
        const lp: CachedLpTrack | null = cachedLp;
        const useCached: boolean = Boolean(
          lp?.song &&
            snapshotMatchesSf({ spId: lp.spId, song: lp.song }, sf)
        );
        lastLiveTrack = {
          url: useCached ? (lp?.url ?? null) : null,
          album: useCached ? (lp?.album ?? null) : (stripExplicit(sf.album) || null),
          song: useCached && lp?.song ? lp.song : sf.track,
          artist: useCached ? (lp?.artist ?? null) : sf.artist,
          spId: useCached ? (lp?.spId ?? null) : sf.spotifyId,
          artistId: useCached ? (lp?.artistId ?? null) : sf.artistSpotifyId,
          seenAtMs: now,
        };
      }

      prevLiveUrl = live?.url ?? null;

      const activeOverride = live ?? cachedLp;
      const effectiveSpId =
        (live ? live.spId : cachedLp?.spId ?? sf.spotifyId) ?? null;
      const effectiveArtistSpId =
        (live ? live.artistId : cachedLp?.artistId) ??
        (sf.artistSpotifyId && normalizeArtistKey(activeOverride?.artist?.split(",")[0] ?? sf.primaryArtist) === normalizeArtistKey(sf.primaryArtist)
          ? sf.artistSpotifyId
          : null);

      const displayTrack = activeOverride?.song || sf.track;
      const displayArtist = activeOverride?.artist || sf.artist;
      const effectivePrimaryArtist = activeOverride?.artist
        ? (activeOverride.artist.split(",")[0]?.trim() || sf.primaryArtist)
        : sf.primaryArtist;

      const sameAsSf =
        Boolean(effectiveSpId && sf.spotifyIds.includes(effectiveSpId)) ||
        normTitle(displayTrack) === normTitle(sf.track);

      console.log(`[LS] Status: ${nowPlaying} | ${displayTrack} — ${displayArtist}`);

      // 5. Direct Spotify Search fallback (only when Lanyard / Spotify OAuth didn't supply art)
      const searchKey = `${displayTrack}::${displayArtist}`;
      if (searchKey !== prevSearchKey) {
        searchFetched = false;
        cachedSpotifyArt = null;
        prevSearchKey = searchKey;
      }

      if (!activeOverride?.url && !searchFetched && isSpotifySearchAvailable) {
        cachedSpotifyArt = await searchTrackAlbumArt(displayTrack, displayArtist);
        searchFetched = true;
        if (cachedSpotifyArt) {
          console.log("[LS] bannerwidgettop: Spotify search");
        }
      }

      // Direct cover art strictly from Lanyard or Spotify (NEVER stats.fm, §4.6)
      const directCoverArt = activeOverride?.url || cachedSpotifyArt || null;

      // bannerwidgettop: directCoverArt → stats.fm bannerUrl only as last-resort fallback
      let fixedBannerUrl = directCoverArt;
      if (!fixedBannerUrl && sf.bannerUrl && sameAsSf) {
        fixedBannerUrl = sf.bannerUrl;
        if (DEBUG) console.log("[LS] bannerwidgettop: stats.fm (fallback)");
      }
      if (
        fixedBannerUrl &&
        (fixedBannerUrl.includes("lastfm") || fixedBannerUrl.includes("last.fm")) &&
        !fixedBannerUrl.startsWith("https://wsrv.nl/")
      ) {
        fixedBannerUrl = `https://wsrv.nl/?url=${fixedBannerUrl.replace(/^https?:\/\//i, "")}&output=jpg&q=85`;
      }

      // 6. npcount: Last.fm primary (instant userplaycount + multi-key failover) → stats.fm fallback
      // Re-fetches when:
      //  - track changes, OR
      //  - Lanyard start timestamp advances (same song restarted on repeat), OR
      //  - every LS_SLOW_INTERVAL_MS (60s) (catches mid-song scrobble / stats.fm sync delay), OR
      //  - previous count was 0 and stats.fm trackId just appeared.
      const npCountKey = `${displayTrack}::${displayArtist}::${effectiveSpId ?? ""}`;
      const isNewTrack = npCountKey !== prevNpCountKey;
      const replayedOnRepeat =
        !isNewTrack &&
        live?.startTs !== null &&
        live?.startTs !== undefined &&
        prevLiveStartTs !== null &&
        Math.abs(live.startTs - prevLiveStartTs) > 5_000;
      const periodicRefresh =
        !isNewTrack &&
        now - lastNpCountFetch >= LS_SLOW_INTERVAL_MS;

      const shouldRefreshCount =
        isNewTrack ||
        replayedOnRepeat ||
        periodicRefresh ||
        (cachedNpCountVal === 0 && sameAsSf && sf.trackId !== null);

      if (live?.startTs) {
        prevLiveStartTs = live.startTs;
      }

      if (shouldRefreshCount) {
        let count: number | null = null;
        let lfmAlbum: string | null = null;
        let countSource: "last.fm" | "stats.fm" = "stats.fm";

        if (isLastFmPlayCountAvailable) {
          // Prefer Spotify/Lanyard primary artist (never let stats.fm reversed collab order overwrite it).
          // Only use sf.primaryArtist when displayArtist starts with it (preserves comma names like "Tyler, The Creator").
          const preserveSfCommaArtist =
            sameAsSf &&
            Boolean(sf.primaryArtist) &&
            sf.primaryArtist !== "Unknown" &&
            displayArtist.toLowerCase().startsWith(sf.primaryArtist.toLowerCase());
          const lfmArtist = preserveSfCommaArtist
            ? sf.primaryArtist
            : effectivePrimaryArtist;
          const candidateArtists = [
            ...displayArtist.split(/,\s*/),
            ...(sameAsSf ? sf.artist.split(/,\s*/) : []),
          ];
          const lfmRes = await getLastFmTrackPlayCount({
            artist: lfmArtist,
            displayArtist,
            candidateArtists,
            track: displayTrack,
          });
          if (lfmRes !== null) {
            count = lfmRes.count;
            lfmAlbum = lfmRes.albumTitle;
            countSource = "last.fm";
          }
        }

        if (count === null) {
          count = await getTrackPlayCount({
            trackId: sameAsSf ? sf.trackId : null,
            title: displayTrack,
            artist: effectivePrimaryArtist,
            spotifyTrackId: effectiveSpId,
            forceRefresh: replayedOnRepeat || periodicRefresh,
          });
          countSource = "stats.fm";
        }

        const scrobbleAlbum = sameAsSf ? stripExplicit(sf.album) : "";
        const albumTitle = activeOverride?.album || scrobbleAlbum || lfmAlbum;
        const nextNpCount = formatNpCount(count, albumTitle, displayTrack);
        const countChanged = nextNpCount !== cachedNpCount;

        cachedNpCount = nextNpCount;
        cachedNpCountVal = count;
        prevNpCountKey = npCountKey;
        lastNpCountFetch = now;
        if (isNewTrack || countChanged) {
          console.log(`[LS] npcount (${countSource}): ${cachedNpCount}`);
        }
      }

      // 7. Artist image (bannermini) — manual override (from Web Admin) OR non-blocking DB pool (E6, §4.6)
      const currentArtistKey = normalizeArtistKey(effectivePrimaryArtist);
      const currentDisplayKey = `${currentArtistKey}::${displayTrack}`;
      const currentTrackLockKey = buildTrackLockKey(effectivePrimaryArtist, displayTrack);
      const currentTrackLabel = `${displayTrack} — ${displayArtist}`;
      activeDisplayKey = currentDisplayKey;

      let pendingOverrideMark: {
        updatedAt: number;
        trackKey: string;
        trackLabel: string;
      } | null = null;

      if (ARTIST_IMAGE_ENABLED) {
        const miniFallback = directCoverArt ?? AUDIODB_FALLBACK_URL;
        const artistChanged = currentArtistKey !== prevArtistKey;
        const trackChanged = displayTrack !== prevTrack;

        // Check Turso/DB for any manual bannermini override set from Local Web Admin
        let manualOverride: BannerMiniOverride | null = null;
        let overrideReadOk = true;
        try {
          manualOverride = await getBannerMiniOverride();
        } catch (err) {
          overrideReadOk = false;
          if (DEBUG) {
            console.warn(
              `[LS] Failed to read bannermini override: ${(err as Error)?.message ?? err}`
            );
          }
        }

        const ov = overrideReadOk
          ? resolveBannerMiniOverride(
              manualOverride,
              currentTrackLockKey,
              currentTrackLabel
            )
          : ({ action: "none" } as const);

        let usedManualOverride = false;
        let overrideWasCleared = false;

        if (ov.action === "expire") {
          console.log(
            `[LS] Manual bannermini override expired (track changed → ${currentTrackLabel})`
          );
          clearBannerMiniOverride(ov.updatedAt).catch(() => {});
          activeOverrideUpdatedAt = null;
        } else if (ov.action === "apply_new" || ov.action === "keep") {
          const healthyOverrideUrl = await pickWorkingUrl(
            [ov.imageUrl],
            null,
            null,
            "LS-Override"
          );
          if (healthyOverrideUrl) {
            usedManualOverride = true;
            bannerMiniUrl = healthyOverrideUrl;
            activeOverrideUpdatedAt = ov.updatedAt;

            if (ov.action === "apply_new") {
              pendingOverrideMark = {
                updatedAt: ov.updatedAt,
                trackKey: ov.trackKey,
                trackLabel: ov.trackLabel,
              };
              console.log(
                `[LS] bannermini (manual patch): ${bannerMiniUrl} [locked to: ${ov.trackLabel}]`
              );
            } else if (ov.needsAck) {
              pendingOverrideMark = {
                updatedAt: ov.updatedAt,
                trackKey: currentTrackLockKey,
                trackLabel: currentTrackLabel,
              };
            }

            if (artistChanged) {
              prevArtistKey = currentArtistKey;
              const fast = await getCachedPoolFast(effectivePrimaryArtist);
              cachedPool = fast.urls;
              if (fast.needsFetch) {
                fetchAndStorePool(effectivePrimaryArtist, "LS", {
                  spotifyArtistId: effectiveArtistSpId,
                  spotifyTrackId: effectiveSpId,
                })
                  .then((urls) => {
                    if (urls.length > 0 && activeDisplayKey === currentDisplayKey) {
                      cachedPool = urls;
                    }
                  })
                  .catch(() => {});
              }
            }
          } else {
            console.warn(
              `[LS] Manual bannermini URL unhealthy (${ov.imageUrl}) — falling back to automatic pool`
            );
            activeOverrideUpdatedAt = null;
          }
        } else if (overrideReadOk && activeOverrideUpdatedAt !== null) {
          overrideWasCleared = true;
          activeOverrideUpdatedAt = null;
          console.log(
            "[LS] Manual bannermini override cleared → returning to automatic pool"
          );
        }

        if (!usedManualOverride) {
          if (artistChanged) {
            const fast = await getCachedPoolFast(effectivePrimaryArtist);
            cachedPool = fast.urls;
            prevArtistKey = currentArtistKey;

            if (cachedPool.length > 0) {
              bannerMiniUrl = await pickWorkingUrl(cachedPool, null, miniFallback, "LS");
            } else {
              bannerMiniUrl = miniFallback;
              if (directCoverArt) {
                console.log(
                  "[LS] bannermini: no artist image → using Lanyard/Spotify cover art"
                );
              }
            }

            console.log(`[LS] New artist: ${effectivePrimaryArtist}`);
            console.log(`[LS] bannermini: ${bannerMiniUrl}`);
            if (bannerMiniUrl === miniFallback) warmUrl(bannerMiniUrl);

            // E6: NEVER block PATCH on image scraping — run in background!
            if (fast.needsFetch) {
              const targetArtist = effectivePrimaryArtist;
              const targetDisplayKey = currentDisplayKey;
              fetchAndStorePool(targetArtist, "LS", {
                spotifyArtistId: effectiveArtistSpId,
                spotifyTrackId: effectiveSpId,
              })
                .then(async (urls) => {
                  if (urls.length === 0) return;
                  // Only update & re-PATCH if the same song is STILL playing and not manually pinned!
                  if (
                    activeDisplayKey !== targetDisplayKey ||
                    !lastSnapshot ||
                    activeOverrideUpdatedAt !== null
                  ) {
                    if (DEBUG) {
                      console.log(
                        `[LS] Background pool ready for '${targetArtist}' (${urls.length} imgs), track changed or pinned — saved to DB only`
                      );
                    }
                    return;
                  }
                  cachedPool = urls;
                  const freshImg = await pickWorkingUrl(urls, bannerMiniUrl, null, "LS");
                  if (
                    !freshImg ||
                    activeDisplayKey !== targetDisplayKey ||
                    !lastSnapshot ||
                    activeOverrideUpdatedAt !== null
                  ) {
                    return;
                  }
                  bannerMiniUrl = freshImg;
                  sharedLsState.bannerMiniUrl = freshImg;
                  console.log(`[LS] bannermini (background ready): ${freshImg}`);

                  const seqBg = patcher.nextSeq();
                  const builtBg = buildListeningStatsDynamic({
                    ...lastSnapshot,
                    bannerMiniUrl: freshImg,
                  });
                  patcher.submit(seqBg, builtBg.fingerprint, builtBg.dynamic).catch(() => {});
                })
                .catch(() => {});
            }
          } else if (trackChanged || overrideWasCleared) {
            // Re-check 5-min DB/Map cache in case admin updated images recently (§10)
            const fast = await getCachedPoolFast(effectivePrimaryArtist);
            cachedPool = fast.urls;

            if (cachedPool.length > 0) {
              bannerMiniUrl = await pickWorkingUrl(
                cachedPool,
                bannerMiniUrl,
                miniFallback,
                "LS"
              );
            } else {
              bannerMiniUrl = miniFallback;
              if (directCoverArt) {
                console.log(
                  "[LS] bannermini: no artist image → updated to Lanyard/Spotify cover art"
                );
              }
            }
            console.log(`[LS] bannermini: ${bannerMiniUrl}`);
            if (bannerMiniUrl === miniFallback) warmUrl(bannerMiniUrl);
          } else if (cachedPool.length === 0 && miniFallback !== bannerMiniUrl) {
            bannerMiniUrl = miniFallback;
            console.log(`[LS] bannermini: cover art synced → ${bannerMiniUrl}`);
            warmUrl(bannerMiniUrl);
          }
        }

        prevTrack = displayTrack;
      } else {
        bannerMiniUrl = AUDIODB_FALLBACK_URL;
      }

      sharedLsState.artistName = effectivePrimaryArtist;
      sharedLsState.bannerMiniUrl = bannerMiniUrl;

      // 8. Build payload & submit to serialized coalescing PATCHer
      lastSnapshot = {
        nowPlaying,
        bannerWidgetTop: fixedBannerUrl,
        displayTrack,
        displayArtist,
        npCount: cachedNpCount,
        slow: cachedSlow,
      };

      const seq = patcher.nextSeq();
      const { dynamic, fingerprint } = buildListeningStatsDynamic({
        ...lastSnapshot,
        bannerMiniUrl,
      });

      if (fingerprint !== patcher.getLastAckedFingerprint()) {
        if (fixedBannerUrl) {
          console.log(
            fixedBannerUrl.includes("wsrv.nl")
              ? "[LS] bannerwidgettop: wsrv.nl proxy → OK"
              : "[LS] bannerwidgettop: direct URL → OK"
          );
        } else {
          console.log(
            "[LS] bannerwidgettop: absent (no album art) → Discord will show fallback"
          );
        }
      }

      await patcher.submit(seq, fingerprint, dynamic);

      if (pendingOverrideMark) {
        const acked = patcher.getLastAckedFingerprint() === fingerprint;
        await markBannerMiniOverrideApplied(
          pendingOverrideMark.updatedAt,
          pendingOverrideMark.trackKey,
          pendingOverrideMark.trackLabel,
          acked
        ).catch(() => {});
      }
    } catch (err) {
      console.error(`[LS] ERROR: ${(err as Error)?.message ?? err}`);
    }

    // Sleep LS_FAST_INTERVAL_MS in 5s slices so manual bannermini patches from Local Web Admin
    // wake the loop early (~1–5s) without extra Lanyard/Spotify/stats.fm calls while idle.
    const sleepUntil = Date.now() + LS_FAST_INTERVAL_MS;
    while (!signal.aborted) {
      const remaining = sleepUntil - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(OVERRIDE_POLL_STEP_MS, remaining));
      if (signal.aborted || Date.now() >= sleepUntil) break;
      if (!ARTIST_IMAGE_ENABLED) continue;
      try {
        const ovCheck = await getBannerMiniOverride();
        const hasNewPatch = Boolean(
          ovCheck &&
            (!ovCheck.lockedTrackKey || ovCheck.updatedAt !== activeOverrideUpdatedAt)
        );
        const wasCleared = !ovCheck && activeOverrideUpdatedAt !== null;
        if (hasNewPatch || wasCleared) {
          if (DEBUG) {
            console.log("[LS] Waking early for manual bannermini override change");
          }
          break;
        }
      } catch {
        // ignore transient DB hiccup during sleep slice
      }
    }
  }

  patcher.dispose();
  console.log("[LS] Loop stopped");
}
