import {
  DEBUG,
  ROTATION_INTERVAL_MS,
  ROTATION_LABELS,
  ROTATION_ORDER,
  STATIC_INTERVAL_MS,
  STATSFM_USERNAME,
  TA_APPLICATION_ID,
  TA_BOT_TOKEN,
  TA_SUBTITLE3,
  TOPARTISTS_RANGE,
  TOPARTISTS_ROTATE,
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
  warmUrl,
} from "../imagePool.js";
import {
  getTopItems,
  type StatsFmTopArtistItem,
} from "../sources/statsfm.js";
import { sharedLsState } from "./listeningStats.js";

function toTitleCase(s: string): string {
  return s.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export async function runTopArtistsLoop(signal: AbortSignal): Promise<void> {
  const patcher = new DiscordWidgetPatcher({
    appId: TA_APPLICATION_ID,
    botToken: TA_BOT_TOKEN,
    userId: USER_ID,
    label: "TA",
  });

  let rotationIdx = Math.max(0, ROTATION_ORDER.indexOf(TOPARTISTS_RANGE));
  let prevStaticFp = "";

  console.log("[TA] Loop started");

  while (!signal.aborted) {
    const currentRange = TOPARTISTS_ROTATE
      ? (ROTATION_ORDER[rotationIdx] ?? "lifetime")
      : TOPARTISTS_RANGE;
    const rangeLabel = ROTATION_LABELS[currentRange] ?? currentRange;

    try {
      const items = await getTopItems<StatsFmTopArtistItem>(
        "artists",
        currentRange,
        5
      );

      const sharedMini = sharedLsState.bannerMiniUrl;
      const dynamic: DiscordDynamicField[] = [];

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx]!;
        const rank = idx + 1;
        const artist = item.artist;
        const artistName = artist.name;
        const minutes = Math.floor((item.playedMs ?? 0) / 60_000);

        const genres = Array.isArray(artist.genres) ? artist.genres : [];
        const genreStr = genres
          .slice(0, 3)
          .map((g) => toTitleCase(g))
          .join(", ");

        // Non-blocking DB/Map lookup — if missing, trigger background fetch & use stats.fm image now
        const fast = await getCachedPoolFast(artistName);
        if (fast.needsFetch) {
          fetchAndStorePool(artistName, "TA", {
            spotifyArtistId: artist.externalIds?.spotify?.[0] ?? null,
          }).catch(() => {});
        }

        const pool = fast.urls;
        const alt = sharedMini ? pool.filter((u) => u !== sharedMini) : pool;
        const chosen =
          alt.length > 0
            ? alt[Math.floor(Math.random() * alt.length)]
            : pool[0] ?? null;

        const imgUrl = chosen || artist.image || "";
        if (imgUrl) warmUrl(imgUrl);

        const title =
          rank === 1
            ? `#${rank} ${artistName} (${rangeLabel})`
            : `#${rank} ${artistName}`;

        if (imgUrl) {
          dynamic.push({
            type: 3,
            name: `${rank}artistimg`,
            value: { url: imgUrl },
          });
        }
        dynamic.push(
          { type: 1, name: `${rank}artisttitle`, value: title },
          {
            type: 1,
            name: `${rank}minutesplayed`,
            value: `${minutes.toLocaleString("en-US")} Minutes Listened`,
          }
        );

        if (rank === 1 && genreStr) {
          dynamic.push({ type: 1, name: "1genre", value: genreStr });
        }
      }

      const taSub3 =
        TA_SUBTITLE3 || (STATSFM_USERNAME ? `stats.fm/${STATSFM_USERNAME}` : "");
      if (taSub3) {
        dynamic.push({ type: 1, name: "tasubtitle3", value: taSub3 });
      }

      if (TOPARTISTS_ROTATE) {
        console.log(`[TA] Rotation → ${rangeLabel}`);
        const seq = patcher.nextSeq();
        const fp = JSON.stringify(dynamic);
        await patcher.submit(seq, fp, dynamic, true);
        rotationIdx = (rotationIdx + 1) % ROTATION_ORDER.length;
        await sleep(ROTATION_INTERVAL_MS);
      } else {
        const staticFp = JSON.stringify(
          items.map((it) => [it.artist.name, it.playedMs])
        );
        if (staticFp !== prevStaticFp) {
          console.log(`[TA] Data changed, pushing | range=${currentRange}`);
          const seq = patcher.nextSeq();
          const fp = JSON.stringify(dynamic);
          await patcher.submit(seq, fp, dynamic, false);
          if (patcher.getLastAckedFingerprint() === fp) {
            prevStaticFp = staticFp;
          }
        } else if (DEBUG) {
          console.log("[TA] No changes, skip");
        }
        await sleep(STATIC_INTERVAL_MS);
      }
    } catch (err) {
      console.error(`[TA] ERROR: ${(err as Error)?.message ?? err}`);
      await sleep(TOPARTISTS_ROTATE ? ROTATION_INTERVAL_MS : STATIC_INTERVAL_MS);
    }
  }

  patcher.dispose();
  console.log("[TA] Loop stopped");
}
