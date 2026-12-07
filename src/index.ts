import {
  ENABLE_LISTENING_STATS,
  ENABLE_TOP_ARTISTS,
  LS_APPLICATION_ID,
  LS_BOT_TOKEN,
  LS_FAST_INTERVAL_MS,
  LS_SLOW_INTERVAL_MS,
  ROTATION_INTERVAL_MS,
  ROTATION_LABELS,
  ROTATION_ORDER,
  STATIC_INTERVAL_MS,
  STATSFM_USERNAME,
  TA_APPLICATION_ID,
  TA_BOT_TOKEN,
  TOPARTISTS_RANGE,
  TOPARTISTS_ROTATE,
  TURSO_DATABASE_URL,
  USER_ID,
} from "./config.js";
import { getDb, initDb } from "./db.js";
import { runListeningStatsLoop } from "./loops/listeningStats.js";
import { runTopArtistsLoop } from "./loops/topArtists.js";
import {
  getLastFmKeySummary,
  isLastFmPlayCountAvailable,
} from "./sources/lastfm.js";
import {
  isSpotifySearchAvailable,
  isSpotifyUserAvailable,
} from "./sources/spotify.js";

// E8: hard-log unhandled promise rejections without silently swallowing them
process.on("unhandledRejection", (reason) => {
  console.error("[FATAL] Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[FATAL] Uncaught exception:", err);
  process.exit(1);
});

async function main(): Promise<void> {
  if (isSpotifyUserAvailable) {
    console.log("[Spotify] currently-playing + recently-played + Search enabled");
  } else if (isSpotifySearchAvailable) {
    console.log("[Spotify] Search fallback enabled (run `npm run spotify-auth` for exact match)");
  }

  if (USER_ID) {
    console.log("[Lanyard] Presence enabled — song, artist, album, and art (priority 1)");
  }

  if (isLastFmPlayCountAvailable) {
    console.log(
      `[Last.fm] Track playcount enabled (primary, fallback → stats.fm) — ${getLastFmKeySummary()}`
    );
  } else {
    console.log("[Last.fm] Not configured — track playcount using stats.fm only");
  }

  let effectiveLs = ENABLE_LISTENING_STATS;
  let effectiveTa = ENABLE_TOP_ARTISTS;

  if (effectiveLs && !STATSFM_USERNAME) {
    console.warn("[LS] WARNING: STATSFM_USERNAME not set → Listening Stats widget disabled");
    effectiveLs = false;
  }
  if (effectiveLs && !(LS_APPLICATION_ID && LS_BOT_TOKEN)) {
    console.warn("[LS] WARNING: APPLICATION_ID or BOT_TOKEN not set → Listening Stats widget disabled");
    effectiveLs = false;
  }
  if (effectiveTa && !STATSFM_USERNAME) {
    console.warn("[TA] WARNING: STATSFM_USERNAME not set → Top Artists widget disabled");
    effectiveTa = false;
  }
  if (effectiveTa && !(TA_APPLICATION_ID && TA_BOT_TOKEN)) {
    console.warn("[TA] WARNING: TOPARTISTS_APPLICATION_ID or TOPARTISTS_BOT_TOKEN not set → Top Artists widget disabled");
    effectiveTa = false;
  }

  if (!effectiveLs && !effectiveTa) {
    console.error("[ERROR] Both widgets are disabled. Check .env and src/config.ts.");
    process.exit(1);
  }

  const taMode = TOPARTISTS_ROTATE
    ? `rotate=ON | ${ROTATION_ORDER.map((r) => ROTATION_LABELS[r]).join(" → ")} | ${ROTATION_INTERVAL_MS / 1000}s/step | start=${ROTATION_LABELS[TOPARTISTS_RANGE]}`
    : `rotate=OFF | range=${ROTATION_LABELS[TOPARTISTS_RANGE]} | refresh=${STATIC_INTERVAL_MS / 1000}s`;

  const lsStatus = effectiveLs
    ? `✓ fast=${LS_FAST_INTERVAL_MS / 1000}s / slow=${LS_SLOW_INTERVAL_MS / 1000}s (stats.fm)`
    : "✗ disabled";
  const taStatus = effectiveTa ? `✓ ${taMode}` : "✗ disabled";

  console.log("=".repeat(58));
  console.log("   WidgetFM (TypeScript) — Starting");
  console.log(`   Database        : ${TURSO_DATABASE_URL.startsWith("file:") ? TURSO_DATABASE_URL : "Turso (libsql)"}`);
  console.log(`   Listening Stats : ${lsStatus}`);
  console.log(`   Top Artists     : ${taStatus}`);
  console.log("=".repeat(58));

  await initDb();
  const db = getDb();
  const countRes = await db.execute(
    `SELECT COUNT(DISTINCT artist_key) AS artists, COUNT(*) AS urls FROM artist_images WHERE is_blacklisted = 0`
  );
  console.log(
    `[DB] Ready: ${countRes.rows[0]?.artists ?? 0} artist(s), ${countRes.rows[0]?.urls ?? 0} active image URL(s)`
  );

  const ac = new AbortController();
  const shutdown = (sig: string) => {
    console.log(`\n[EXIT] Received ${sig}, shutting down cleanly...`);
    ac.abort();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // E8: two completely independent async loops (no shared await chain)
  const loops: Promise<void>[] = [];
  if (effectiveLs) loops.push(runListeningStatsLoop(ac.signal));
  if (effectiveTa) loops.push(runTopArtistsLoop(ac.signal));

  await Promise.allSettled(loops);
  db.close();
}

main().catch((err) => {
  console.error("[FATAL] Startup error:", err);
  process.exit(1);
});
