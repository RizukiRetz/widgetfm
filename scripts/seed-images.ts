import fs from "node:fs";
import path from "node:path";
import {
  extractLastFmHash,
  getBlacklistedHashes,
  getDb,
  inferSourceFromUrl,
  initDb,
  normalizeArtistKey,
} from "../src/db.js";
import { TURSO_DATABASE_URL } from "../src/config.js";

interface RawCacheEntry {
  urls?: string[];
  fetched_at?: number;
}

interface MergedArtistGroup {
  artistKey: string;
  displayName: string;
  sourceNames: string[];
  fetchedAt: number;
  urls: string[];
}

async function main(): Promise<void> {
  const cachePath = path.resolve(process.cwd(), "image_cache.json");
  if (!fs.existsSync(cachePath)) {
    console.error(`[Seed] image_cache.json not found at ${cachePath}`);
    process.exit(1);
  }

  console.log(`[Seed] Target DB: ${TURSO_DATABASE_URL}`);
  await initDb();
  const db = getDb();
  const blacklisted = await getBlacklistedHashes();

  const raw = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as Record<
    string,
    RawCacheEntry
  >;

  const rawArtistCount = Object.keys(raw).length;

  // 1. Group entries by normalized artist_key (casing merge rule §4.2)
  const grouped = new Map<
    string,
    { entries: { name: string; urls: string[]; fetchedAt: number }[] }
  >();

  for (const [name, entry] of Object.entries(raw)) {
    const key = normalizeArtistKey(name);
    if (!key) continue;
    const urls = Array.isArray(entry?.urls)
      ? entry.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      : [];
    const fetchedAt =
      typeof entry?.fetched_at === "number" && Number.isFinite(entry.fetched_at)
        ? Math.floor(entry.fetched_at)
        : Math.floor(Date.now() / 1000);

    const bucket = grouped.get(key) ?? { entries: [] };
    bucket.entries.push({ name: name.trim(), urls, fetchedAt });
    grouped.set(key, bucket);
  }

  let mergedCasingGroups = 0;
  let totalRawUrls = 0;
  let dedupedUrlsSkipped = 0;
  let directLastFmKept = 0;
  let blacklistedMarked = 0;
  let emptyArtistsSeeded = 0;
  let nonEmptyArtists = 0;

  const mergedGroups: MergedArtistGroup[] = [];

  for (const [artistKey, bucket] of grouped.entries()) {
    if (bucket.entries.length > 1) {
      mergedCasingGroups++;
    }

    // Prefer the display name from the entry with the most URLs (non-empty first)
    const sortedEntries = [...bucket.entries].sort(
      (a, b) => b.urls.length - a.urls.length
    );
    const displayName = sortedEntries[0]!.name;
    const fetchedAt = Math.max(...bucket.entries.map((e) => e.fetchedAt));

    const seenUrl = new Set<string>();
    const seenHash = new Set<string>();
    const uniqueUrls: string[] = [];

    for (const entry of sortedEntries) {
      for (const rawUrl of entry.urls) {
        totalRawUrls++;
        const url = rawUrl.trim();
        const lfmHash = extractLastFmHash(url);

        if (seenUrl.has(url) || (lfmHash && seenHash.has(lfmHash))) {
          dedupedUrlsSkipped++;
          continue;
        }

        seenUrl.add(url);
        if (lfmHash) seenHash.add(lfmHash);

        // Keep direct lastfm.freetls.fastly.net URLs as-is (per owner decision)
        if (
          !url.startsWith("https://wsrv.nl/") &&
          (url.includes("lastfm.freetls.fastly.net") ||
            url.includes("lastfm-img.freetls.fastly.net"))
        ) {
          directLastFmKept++;
        }

        uniqueUrls.push(url);
      }
    }

    mergedGroups.push({
      artistKey,
      displayName,
      sourceNames: bucket.entries.map((e) => `${e.name}(${e.urls.length})`),
      fetchedAt,
      urls: uniqueUrls,
    });
  }

  // 2. Write to DB in batches (idempotent)
  let rowsInserted = 0;
  const BATCH_SIZE = 200;
  let pendingStmts: { sql: string; args: (string | number | null)[] }[] = [];

  const flush = async () => {
    if (pendingStmts.length === 0) return;
    const results = await db.batch(pendingStmts, "write");
    for (const r of results) {
      rowsInserted += r.rowsAffected ?? 0;
    }
    pendingStmts = [];
  };

  for (const group of mergedGroups) {
    if (group.urls.length === 0) {
      emptyArtistsSeeded++;
      pendingStmts.push({
        sql: `INSERT OR IGNORE INTO artist_fetch_state
              (artist_key, artist_name, last_attempt_at, next_retry_at, attempt_count, last_error)
              VALUES (?, ?, ?, 0, 0, 'seeded_empty')`,
        args: [group.artistKey, group.displayName, group.fetchedAt],
      });
    } else {
      nonEmptyArtists++;
      for (const url of group.urls) {
        const source = inferSourceFromUrl(url);
        const lfmHash = extractLastFmHash(url);
        const isBlacklisted = lfmHash && blacklisted.has(lfmHash) ? 1 : 0;
        if (isBlacklisted) blacklistedMarked++;

        pendingStmts.push({
          sql: `INSERT OR IGNORE INTO artist_images
                (artist_key, artist_name, source, original_url, cached_url, lastfm_hash, is_blacklisted, fetched_at, expires_at, attempt_count)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
          args: [
            group.artistKey,
            group.displayName,
            source,
            url,
            url,
            lfmHash,
            isBlacklisted,
            group.fetchedAt,
          ],
        });
      }
    }

    if (pendingStmts.length >= BATCH_SIZE) {
      await flush();
    }
  }
  await flush();

  // Report merged casing groups explicitly
  for (const g of mergedGroups) {
    if (g.sourceNames.length > 1) {
      console.log(
        `[Seed] Merged casing group '${g.artistKey}': [${g.sourceNames.join(", ")}] → '${g.displayName}' (${g.urls.length} unique URLs)`
      );
    }
  }

  const countImg = await db.execute(`SELECT COUNT(*) AS c FROM artist_images`);
  const countEmpty = await db.execute(`SELECT COUNT(*) AS c FROM artist_fetch_state`);

  console.log("\n=== Seed Summary ===");
  console.log(`  Raw artist keys in JSON : ${rawArtistCount}`);
  console.log(`  Unique artist_key       : ${mergedGroups.length} (${mergedCasingGroups} casing groups merged)`);
  console.log(`  Non-empty artists       : ${nonEmptyArtists}`);
  console.log(`  Empty artists (retry=0) : ${emptyArtistsSeeded}`);
  console.log(`  Raw URLs read           : ${totalRawUrls}`);
  console.log(`  Duplicate URLs skipped  : ${dedupedUrlsSkipped}`);
  console.log(`  Direct Last.fm kept     : ${directLastFmKept}`);
  console.log(`  Blacklisted marked      : ${blacklistedMarked}`);
  console.log(`  Rows inserted this run  : ${rowsInserted}`);
  console.log(`  DB artist_images total  : ${countImg.rows[0]?.c}`);
  console.log(`  DB fetch_state total    : ${countEmpty.rows[0]?.c}`);
}

main().catch((err) => {
  console.error("[Seed] Fatal error:", err);
  process.exit(1);
});
