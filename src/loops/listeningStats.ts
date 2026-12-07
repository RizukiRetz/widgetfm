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
} from "../sources/spotify.js";
import {
  getRecentStream,
  getTopItems,
  getTrackPlayCount,
  getUserStats,
  normTitle,
  type UserStats,
} from "../sources/statsfm.js";
import { normalizeArtistKey } from "../db.js";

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

  let prevNpCountKey = "";
  let cachedNpCount = "";
  let cachedNpCountVal = -1;
  let lastNpCountFetch = 0;
  let prevLiveStartTs: number | null = null;

  let prevArtKey = "";
  let prevLiveUrl: string | null = null;
  let spotifyLpFetched = false;
  let lastLiveTrack: {
    url: string | null;
    album: string | null;
    song: string;
    artist: string | null;
    spId: string | null;
    artistId: string | null;
  } | null = null;
  let cachedLp: {
    url: string | null;
    album: string | null;
    song: string | null;
    artist: string | null;
    spId: string | null;
    artistId: string | null;
  } | null = null;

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

      const artKey = `${sf.trackId ?? sf.track}::${sf.artist}`;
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
        } else if (nowPlaying === "Now Playing" && isSpotifyUserAvailable) {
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
            console.log("[LS] Now Playing → Last Played (Lanyard + Spotify inactive)");
          }
        }
      } else if (nowPlaying === "Now Playing" && isSpotifyUserAvailable) {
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
        } else {
          nowPlaying = "Last Played";
          console.log("[LS] Now Playing → Last Played (Spotify inactive)");
        }
      }

      prevLiveUrl = live?.url ?? null;
      if (live?.song) {
        lastLiveTrack = {
          url: live.url,
          album: live.album,
          song: live.song,
          artist: live.artist,
          spId: live.spId,
          artistId: live.artistId,
        };
      }

      // 4. Last Played metadata override (prevents artwork changes & reversed stats.fm collab artists):
      //    4a. Retain exact Lanyard/Spotify snapshot from the song that just finished/paused
      //    4b. Spotify /me/player/recently-played (exact release + artist order)
      //    4c. Spotify GET /v1/tracks/{sf.spotifyId} (exact release on cold start / paused track)
      if (nowPlaying === "Last Played" && !live && !cachedLp && lastLiveTrack) {
        const matchesLastId = Boolean(
          lastLiveTrack.spId && sf.spotifyIds.includes(lastLiveTrack.spId)
        );
        const matchesLastTitle =
          normTitle(lastLiveTrack.song) === normTitle(sf.track);
        if (matchesLastId || matchesLastTitle) {
          cachedLp = { ...lastLiveTrack };
          spotifyLpFetched = true;
          console.log(
            `[LS] Last Played: retained live metadata → ${cachedLp.song} — ${cachedLp.artist ?? sf.artist}`
          );
        }
      }

      if (nowPlaying === "Last Played" && !live && !spotifyLpFetched) {
        spotifyLpFetched = true;
        if (isSpotifyUserAvailable) {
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

        if (!cachedLp && sf.spotifyId && isSpotifySearchAvailable) {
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

      // 7. Artist image (bannermini) — non-blocking DB lookup + background fetch (E6, §4.6)
      const currentArtistKey = normalizeArtistKey(effectivePrimaryArtist);
      const currentDisplayKey = `${currentArtistKey}::${displayTrack}`;
      activeDisplayKey = currentDisplayKey;

      if (ARTIST_IMAGE_ENABLED) {
        const miniFallback = directCoverArt ?? AUDIODB_FALLBACK_URL;
        const artistChanged = currentArtistKey !== prevArtistKey;
        const trackChanged = displayTrack !== prevTrack;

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
                // Only update & re-PATCH if the same song is STILL playing!
                if (activeDisplayKey !== targetDisplayKey || !lastSnapshot) {
                  if (DEBUG) {
                    console.log(
                      `[LS] Background pool ready for '${targetArtist}' (${urls.length} imgs), track changed — saved to DB only`
                    );
                  }
                  return;
                }
                cachedPool = urls;
                const freshImg = await pickWorkingUrl(urls, bannerMiniUrl, null, "LS");
                if (!freshImg || activeDisplayKey !== targetDisplayKey || !lastSnapshot) return;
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
        } else if (trackChanged) {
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
    } catch (err) {
      console.error(`[LS] ERROR: ${(err as Error)?.message ?? err}`);
    }

    await sleep(LS_FAST_INTERVAL_MS);
  }

  patcher.dispose();
  console.log("[LS] Loop stopped");
}
