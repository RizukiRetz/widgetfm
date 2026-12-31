import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TURSO_DATABASE_URL } from "../src/config.js";
import {
  clearBannerMiniOverride,
  extractLastFmHash,
  getBannerMiniOverride,
  getDb,
  initDb,
  normalizeArtistKey,
  setBannerMiniOverride,
} from "../src/db.js";
import { fetchWithTimeout } from "../src/http.js";
import {
  fetchAndStorePool,
  invalidateArtistMemCache,
} from "../src/imagePool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "index.html");

// ── Parse CLI args (--host, --port) & env vars ───────────────────────────────
function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

const HOST = (getArg("--host") ?? process.env.ADMIN_HOST ?? "127.0.0.1").trim();
const PORT = Number(getArg("--port") ?? process.env.ADMIN_PORT ?? "3000") || 3000;
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN ?? "").trim();

const IS_LOOPBACK =
  HOST === "127.0.0.1" || HOST === "localhost" || HOST === "::1";

if (!IS_LOOPBACK && !ADMIN_TOKEN) {
  console.error(
    `[Admin] REFUSED TO START: binding to non-loopback host '${HOST}' requires ADMIN_TOKEN in .env!`
  );
  console.error(
    `[Admin] Set ADMIN_TOKEN=<strong-secret> in .env or bind to 127.0.0.1 (default).`
  );
  process.exit(1);
}

// ── Auth middleware (required when bound to LAN / 0.0.0.0) ───────────────────
function isAuthorized(req: http.IncomingMessage, url: URL): boolean {
  if (IS_LOOPBACK && !ADMIN_TOKEN) return true;
  if (!ADMIN_TOKEN) return false;

  const auth = req.headers.authorization ?? "";
  if (auth === `Bearer ${ADMIN_TOKEN}`) return true;

  const headerTok = req.headers["x-admin-token"];
  if (headerTok === ADMIN_TOKEN) return true;

  const queryTok = url.searchParams.get("token");
  if (queryTok === ADMIN_TOKEN) return true;

  const cookie = req.headers.cookie ?? "";
  const match = /(?:^|;\s*)widgetfm_admin_token=([^;]+)/.exec(cookie);
  if (match?.[1] && decodeURIComponent(match[1]) === ADMIN_TOKEN) return true;

  return false;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1_048_576) {
      throw new Error("Payload too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  return raw ? JSON.parse(raw) : {};
}

const PHOTON_PARAMS = new Set([
  "ssl", "fit", "resize", "w", "h", "crop", "quality", "strip", "zoom", "lb", "ulb",
]);

function unwrapProxyImageUrl(rawUrl: string): string {
  let current = rawUrl.trim();
  for (let depth = 0; depth < 3; depth++) {
    if (!/^https?:\/\//i.test(current)) break;
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      break;
    }
    const host = parsed.hostname.toLowerCase();

    if (/^i[0-3]\.wp\.com$/i.test(host)) {
      const stripped = parsed.pathname.replace(/^\/+/, "");
      const slashIdx = stripped.indexOf("/");
      if (slashIdx > 0) {
        const targetHost = stripped.slice(0, slashIdx);
        const targetPath = stripped.slice(slashIdx);
        if (targetHost.includes(".")) {
          const proto = parsed.searchParams.get("ssl") === "0" ? "http:" : "https:";
          const kept = new URLSearchParams();
          for (const [k, v] of parsed.searchParams.entries()) {
            if (!PHOTON_PARAMS.has(k.toLowerCase())) kept.append(k, v);
          }
          const qs = kept.toString();
          current = `${proto}//${targetHost}${targetPath}${qs ? `?${qs}` : ""}`;
          continue;
        }
      }
    }

    if (parsed.pathname === "/_next/image") {
      const inner = (parsed.searchParams.get("url") ?? "").trim();
      if (inner) {
        try {
          current = /^https?:\/\//i.test(inner)
            ? inner
            : new URL(inner, parsed.origin).toString();
          continue;
        } catch {}
      }
    }

    const cfMatch = /^\/cdn-cgi\/image\/[^/]+\/(.+)$/i.exec(parsed.pathname);
    if (cfMatch?.[1]) {
      const target = cfMatch[1];
      current = /^https?:\/\//i.test(target)
        ? `${target}${parsed.search}`
        : `${parsed.origin}/${target.replace(/^\/+/, "")}${parsed.search}`;
      continue;
    }

    if (host === "substackcdn.com") {
      const subMatch = /^\/image\/fetch\/[^/]+\/(https?(?:%3A|:).+)$/i.exec(parsed.pathname);
      if (subMatch?.[1]) {
        try {
          const decoded = decodeURIComponent(subMatch[1]);
          if (/^https?:\/\//i.test(decoded)) {
            current = decoded;
            continue;
          }
        } catch {}
      }
    }

    break;
  }
  return current;
}

function toWsrvSquare(rawUrl: string): string {
  if (/^https?:\/\/(?:wsrv\.nl|images\.weserv\.nl)\//i.test(rawUrl)) return rawUrl;
  const unwrapped = unwrapProxyImageUrl(rawUrl);
  const noHttps = unwrapped.replace(/^https:\/\//i, "");
  const encodedSrc =
    /[?&#\s+]/.test(noHttps) || /^http:\/\//i.test(unwrapped)
      ? encodeURIComponent(unwrapped)
      : noHttps;
  return `https://wsrv.nl/?url=${encodedSrc}&w=300&h=300&fit=cover&a=entropy&output=jpg&q=80`;
}

const PREFER_GET_STATUS_RE =
  /^https?:\/\/(?:wsrv\.nl|images\.weserv\.nl|(?:lastfm|lastfm-img)\.freetls\.fastly\.net)\//i;

async function checkUrlStatus(url: string): Promise<{
  ok: boolean;
  status: number;
  contentType: string;
  error?: string;
}> {
  try {
    const preferGet = PREFER_GET_STATUS_RE.test(url);
    let res = await fetchWithTimeout(
      url,
      { method: preferGet ? "GET" : "HEAD" },
      6_500
    );
    if (preferGet) {
      res.body?.cancel().catch(() => {});
    } else if (res.status === 405 || res.status === 403) {
      res = await fetchWithTimeout(url, { method: "GET" }, 6_500);
      res.body?.cancel().catch(() => {});
    }
    const contentType = res.headers.get("content-type") ?? "";
    const isImage = contentType.toLowerCase().startsWith("image/");
    return {
      ok: res.status >= 200 && res.status < 300 && isImage,
      status: res.status,
      contentType,
      ...(res.ok && !isImage ? { error: `non-image (${contentType || "unknown"})` } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      contentType: "",
      error: (err as Error)?.message ?? "network_error",
    };
  }
}

function getLanIps(): string[] {
  const ips: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family === "IPv4" && !addr.internal) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}

// ── API Router ───────────────────────────────────────────────────────────────
async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const pathname = url.pathname;
  const method = req.method ?? "GET";

  // Serve UI HTML (if token passed via ?token=..., set HttpOnly cookie for convenience)
  if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    if (!isAuthorized(req, url)) {
      res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body style="background:#111;color:#eee;font-family:sans-serif;padding:2rem;">
        <h2>WidgetFM Admin — Authentication Required</h2>
        <p>Open with <code>?token=YOUR_ADMIN_TOKEN</code> or send header <code>Authorization: Bearer YOUR_ADMIN_TOKEN</code>.</p>
        </body></html>`
      );
      return;
    }

    const headers: Record<string, string> = {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    };
    const qTok = url.searchParams.get("token");
    if (ADMIN_TOKEN && qTok === ADMIN_TOKEN) {
      headers["Set-Cookie"] =
        `widgetfm_admin_token=${encodeURIComponent(ADMIN_TOKEN)}; Path=/; HttpOnly; SameSite=Strict`;
    }
    res.writeHead(200, headers);
    res.end(fs.readFileSync(HTML_PATH, "utf-8"));
    return;
  }

  // All /api/* endpoints require auth when ADMIN_TOKEN is configured
  if (pathname.startsWith("/api/")) {
    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const db = getDb();

    // GET /api/stats — dashboard summary
    if (method === "GET" && pathname === "/api/stats") {
      const [imgStats, emptyStats, blStats, mapStats] = await Promise.all([
        db.execute(`
          SELECT
            COUNT(DISTINCT artist_key) AS artists_with_images,
            COUNT(*) AS total_rows,
            SUM(CASE WHEN is_blacklisted = 0 THEN 1 ELSE 0 END) AS active_urls,
            SUM(CASE WHEN is_blacklisted = 1 THEN 1 ELSE 0 END) AS blacklisted_rows,
            SUM(CASE WHEN is_blacklisted = 0 AND cached_url NOT LIKE 'https://wsrv.nl/%' AND (cached_url LIKE '%lastfm%' OR cached_url LIKE '%fastly.net%') THEN 1 ELSE 0 END) AS direct_lastfm_urls
          FROM artist_images
        `),
        db.execute(`SELECT COUNT(*) AS empty_artists FROM artist_fetch_state`),
        db.execute(`SELECT COUNT(*) AS blacklisted_hashes FROM blacklisted_hashes`),
        db.execute(`SELECT COUNT(*) AS mapped_tracks FROM track_id_map`),
      ]);
      const r = imgStats.rows[0];
      sendJson(res, 200, {
        dbTarget: TURSO_DATABASE_URL.startsWith("file:")
          ? TURSO_DATABASE_URL
          : "Turso (libsql)",
        artistsWithImages: Number(r?.artists_with_images ?? 0),
        activeUrls: Number(r?.active_urls ?? 0),
        blacklistedRows: Number(r?.blacklisted_rows ?? 0),
        directLastFmUrls: Number(r?.direct_lastfm_urls ?? 0),
        emptyArtists: Number(emptyStats.rows[0]?.empty_artists ?? 0),
        blacklistedHashes: Number(blStats.rows[0]?.blacklisted_hashes ?? 0),
        mappedTracks: Number(mapStats.rows[0]?.mapped_tracks ?? 0),
      });
      return;
    }

    // GET /api/artists?q=...&filter=all|filled|empty|direct&limit=100&offset=0
    if (method === "GET" && pathname === "/api/artists") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const filter = (url.searchParams.get("filter") ?? "all").trim();
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
      const like = `%${q}%`;

      if (filter === "empty") {
        const resRows = await db.execute({
          sql: `SELECT artist_key, artist_name, last_attempt_at, next_retry_at, attempt_count, last_error
                FROM artist_fetch_state
                WHERE (? = '' OR artist_key LIKE ? OR LOWER(artist_name) LIKE ?)
                ORDER BY artist_key ASC
                LIMIT ? OFFSET ?`,
          args: [q, like, like, limit, offset],
        });
        sendJson(res, 200, {
          items: resRows.rows.map((r) => ({
            artistKey: String(r.artist_key),
            artistName: String(r.artist_name),
            activeCount: 0,
            blacklistedCount: 0,
            directLastFmCount: 0,
            sampleUrl: null,
            isEmpty: true,
            attemptCount: Number(r.attempt_count ?? 0),
            lastAttemptAt: Number(r.last_attempt_at ?? 0),
            nextRetryAt: Number(r.next_retry_at ?? 0),
            lastError: r.last_error ? String(r.last_error) : null,
          })),
        });
        return;
      }

      if (filter === "direct") {
        const resRows = await db.execute({
          sql: `SELECT
                  artist_key,
                  MIN(artist_name) AS artist_name,
                  SUM(CASE WHEN is_blacklisted = 0 THEN 1 ELSE 0 END) AS active_count,
                  SUM(CASE WHEN is_blacklisted = 1 THEN 1 ELSE 0 END) AS blacklisted_count,
                  SUM(CASE WHEN is_blacklisted = 0 AND cached_url NOT LIKE 'https://wsrv.nl/%' AND (cached_url LIKE '%lastfm%' OR cached_url LIKE '%fastly.net%') THEN 1 ELSE 0 END) AS direct_lfm_count,
                  MIN(CASE WHEN is_blacklisted = 0 THEN cached_url END) AS sample_url
                FROM artist_images
                WHERE (? = '' OR artist_key LIKE ? OR LOWER(artist_name) LIKE ?)
                GROUP BY artist_key
                HAVING direct_lfm_count > 0
                ORDER BY artist_key ASC
                LIMIT ? OFFSET ?`,
          args: [q, like, like, limit, offset],
        });
        sendJson(res, 200, {
          items: resRows.rows.map((r) => ({
            artistKey: String(r.artist_key),
            artistName: String(r.artist_name),
            activeCount: Number(r.active_count ?? 0),
            blacklistedCount: Number(r.blacklisted_count ?? 0),
            directLastFmCount: Number(r.direct_lfm_count ?? 0),
            sampleUrl: r.sample_url ? String(r.sample_url) : null,
            isEmpty: false,
          })),
        });
        return;
      }

      // filter === 'filled' or 'all'
      const unionSql =
        filter === "filled"
          ? `SELECT
               artist_key,
               MIN(artist_name) AS artist_name,
               SUM(CASE WHEN is_blacklisted = 0 THEN 1 ELSE 0 END) AS active_count,
               SUM(CASE WHEN is_blacklisted = 1 THEN 1 ELSE 0 END) AS blacklisted_count,
               SUM(CASE WHEN is_blacklisted = 0 AND cached_url NOT LIKE 'https://wsrv.nl/%' AND (cached_url LIKE '%lastfm%' OR cached_url LIKE '%fastly.net%') THEN 1 ELSE 0 END) AS direct_lfm_count,
               MIN(CASE WHEN is_blacklisted = 0 THEN cached_url END) AS sample_url,
               0 AS is_empty
             FROM artist_images
             WHERE (? = '' OR artist_key LIKE ? OR LOWER(artist_name) LIKE ?)
             GROUP BY artist_key
             ORDER BY artist_key ASC
             LIMIT ? OFFSET ?`
          : `SELECT * FROM (
               SELECT
                 artist_key,
                 MIN(artist_name) AS artist_name,
                 SUM(CASE WHEN is_blacklisted = 0 THEN 1 ELSE 0 END) AS active_count,
                 SUM(CASE WHEN is_blacklisted = 1 THEN 1 ELSE 0 END) AS blacklisted_count,
                 SUM(CASE WHEN is_blacklisted = 0 AND cached_url NOT LIKE 'https://wsrv.nl/%' AND (cached_url LIKE '%lastfm%' OR cached_url LIKE '%fastly.net%') THEN 1 ELSE 0 END) AS direct_lfm_count,
                 MIN(CASE WHEN is_blacklisted = 0 THEN cached_url END) AS sample_url,
                 0 AS is_empty
               FROM artist_images
               WHERE (? = '' OR artist_key LIKE ? OR LOWER(artist_name) LIKE ?)
               GROUP BY artist_key
               UNION ALL
               SELECT
                 artist_key,
                 artist_name,
                 0 AS active_count,
                 0 AS blacklisted_count,
                 0 AS direct_lfm_count,
                 NULL AS sample_url,
                 1 AS is_empty
               FROM artist_fetch_state
               WHERE (? = '' OR artist_key LIKE ? OR LOWER(artist_name) LIKE ?)
             )
             ORDER BY artist_key ASC
             LIMIT ? OFFSET ?`;

      const args =
        filter === "filled"
          ? [q, like, like, limit, offset]
          : [q, like, like, q, like, like, limit, offset];

      const resRows = await db.execute({ sql: unionSql, args });
      sendJson(res, 200, {
        items: resRows.rows.map((r) => ({
          artistKey: String(r.artist_key),
          artistName: String(r.artist_name),
          activeCount: Number(r.active_count ?? 0),
          blacklistedCount: Number(r.blacklisted_count ?? 0),
          directLastFmCount: Number(r.direct_lfm_count ?? 0),
          sampleUrl: r.sample_url ? String(r.sample_url) : null,
          isEmpty: Number(r.is_empty ?? 0) === 1,
        })),
      });
      return;
    }

    // GET /api/artist?key=... — full image pool + fetch state for one artist
    if (method === "GET" && pathname === "/api/artist") {
      const rawKey = url.searchParams.get("key") ?? "";
      const artistKey = normalizeArtistKey(rawKey);
      if (!artistKey) {
        sendJson(res, 400, { error: "Missing key" });
        return;
      }

      const [imgs, state] = await Promise.all([
        db.execute({
          sql: `SELECT id, artist_key, artist_name, source, original_url, cached_url, lastfm_hash, is_blacklisted, fetched_at
                FROM artist_images
                WHERE artist_key = ?
                ORDER BY is_blacklisted ASC, id DESC`,
          args: [artistKey],
        }),
        db.execute({
          sql: `SELECT artist_name, last_attempt_at, next_retry_at, attempt_count, last_error
                FROM artist_fetch_state
                WHERE artist_key = ? LIMIT 1`,
          args: [artistKey],
        }),
      ]);

      const artistName =
        (imgs.rows[0]?.artist_name
          ? String(imgs.rows[0].artist_name)
          : state.rows[0]?.artist_name
            ? String(state.rows[0].artist_name)
            : rawKey.trim()) || artistKey;

      sendJson(res, 200, {
        artistKey,
        artistName,
        fetchState: state.rows[0]
          ? {
              lastAttemptAt: Number(state.rows[0].last_attempt_at ?? 0),
              nextRetryAt: Number(state.rows[0].next_retry_at ?? 0),
              attemptCount: Number(state.rows[0].attempt_count ?? 0),
              lastError: state.rows[0].last_error ? String(state.rows[0].last_error) : null,
            }
          : null,
        images: imgs.rows.map((r) => ({
          id: Number(r.id),
          source: String(r.source),
          originalUrl: String(r.original_url),
          cachedUrl: String(r.cached_url || r.original_url),
          lastfmHash: r.lastfm_hash ? String(r.lastfm_hash) : null,
          isBlacklisted: Number(r.is_blacklisted) === 1,
          fetchedAt: Number(r.fetched_at ?? 0),
        })),
      });
      return;
    }

    // POST /api/images/add — paste one or more manual URLs for an artist
    if (method === "POST" && pathname === "/api/images/add") {
      const body = await readJsonBody(req);
      const artistName = String(body.artistName ?? "").trim();
      const artistKey = normalizeArtistKey(body.artistKey ?? artistName);
      const wrapWsrv = Boolean(body.wrapWsrv);

      if (!artistKey) {
        sendJson(res, 400, { error: "artistName/artistKey is required" });
        return;
      }

      const entries: Array<{ originalUrl: string; cachedUrl: string }> = [];
      if (Array.isArray(body.items) && body.items.length > 0) {
        for (const it of body.items) {
          const orig = String(it?.originalUrl ?? "").trim();
          const cached = String(it?.cachedUrl ?? orig).trim();
          if (/^https?:\/\//i.test(orig) && /^https?:\/\//i.test(cached)) {
            entries.push({ originalUrl: orig, cachedUrl: cached });
          }
        }
      } else {
        const rawUrls: string[] = Array.isArray(body.urls)
          ? body.urls
          : typeof body.url === "string"
            ? body.url.split(/\r?\n/)
            : [];
        for (const raw of rawUrls) {
          const u = String(raw).trim();
          if (/^https?:\/\//i.test(u)) {
            entries.push({
              originalUrl: u,
              cachedUrl: wrapWsrv ? toWsrvSquare(u) : u,
            });
          }
        }
      }

      if (entries.length === 0) {
        sendJson(res, 400, { error: "Provide at least one valid http(s) URL" });
        return;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      let added = 0;

      for (const entry of entries) {
        const lfmHash =
          extractLastFmHash(entry.originalUrl) ??
          extractLastFmHash(entry.cachedUrl);
        const r = await db.execute({
          sql: `INSERT INTO artist_images
                (artist_key, artist_name, source, original_url, cached_url, lastfm_hash, is_blacklisted, fetched_at, expires_at, attempt_count)
                VALUES (?, ?, 'manual', ?, ?, ?, 0, ?, NULL, 0)
                ON CONFLICT(artist_key, original_url) DO UPDATE SET
                  cached_url = excluded.cached_url,
                  lastfm_hash = COALESCE(excluded.lastfm_hash, artist_images.lastfm_hash),
                  is_blacklisted = 0,
                  expires_at = NULL`,
          args: [
            artistKey,
            artistName || artistKey,
            entry.originalUrl,
            entry.cachedUrl,
            lfmHash,
            nowSec,
          ],
        });
        added += r.rowsAffected ?? 0;
      }

      // Clear empty-pool failure record now that artist has manual images
      await db.execute({
        sql: `DELETE FROM artist_fetch_state WHERE artist_key = ?`,
        args: [artistKey],
      });
      invalidateArtistMemCache(artistKey);

      sendJson(res, 200, { ok: true, artistKey, added });
      return;
    }

    // POST /api/images/blacklist — blacklist by hash (§10 rule) + mark row blacklisted
    if (method === "POST" && pathname === "/api/images/blacklist") {
      const body = await readJsonBody(req);
      const id = Number(body.id);
      const reason = String(body.reason ?? "blacklisted via local admin").trim();
      const permanentDelete = Boolean(body.deleteNonHash);

      if (!Number.isFinite(id) || id <= 0) {
        sendJson(res, 400, { error: "Valid image id required" });
        return;
      }

      const rowRes = await db.execute({
        sql: `SELECT id, artist_key, original_url, cached_url, lastfm_hash FROM artist_images WHERE id = ? LIMIT 1`,
        args: [id],
      });
      const row = rowRes.rows[0];
      if (!row) {
        sendJson(res, 404, { error: "Image not found" });
        return;
      }

      const artistKey = String(row.artist_key);
      const lfmHash =
        (row.lastfm_hash ? String(row.lastfm_hash) : null) ??
        extractLastFmHash(String(row.original_url)) ??
        extractLastFmHash(String(row.cached_url ?? ""));
      const nowSec = Math.floor(Date.now() / 1000);

      if (lfmHash) {
        // §10 mandatory rule: record hash in blacklisted_hashes so re-scrape never re-adds it
        await db.batch(
          [
            {
              sql: `INSERT OR IGNORE INTO blacklisted_hashes (hash, reason, created_at) VALUES (?, ?, ?)`,
              args: [lfmHash.toLowerCase(), reason, nowSec],
            },
            {
              sql: `UPDATE artist_images SET is_blacklisted = 1, lastfm_hash = ? WHERE lastfm_hash = ? OR id = ?`,
              args: [lfmHash.toLowerCase(), lfmHash.toLowerCase(), id],
            },
          ],
          "write"
        );
      } else if (permanentDelete) {
        await db.execute({
          sql: `DELETE FROM artist_images WHERE id = ?`,
          args: [id],
        });
      } else {
        await db.execute({
          sql: `UPDATE artist_images SET is_blacklisted = 1 WHERE id = ?`,
          args: [id],
        });
      }

      invalidateArtistMemCache(artistKey);
      sendJson(res, 200, { ok: true, id, lfmHash, deleted: !lfmHash && permanentDelete });
      return;
    }

    // POST /api/images/unblacklist — restore an image & remove its hash from blacklisted_hashes
    if (method === "POST" && pathname === "/api/images/unblacklist") {
      const body = await readJsonBody(req);
      const id = Number(body.id);
      if (!Number.isFinite(id) || id <= 0) {
        sendJson(res, 400, { error: "Valid image id required" });
        return;
      }

      const rowRes = await db.execute({
        sql: `SELECT artist_key, lastfm_hash FROM artist_images WHERE id = ? LIMIT 1`,
        args: [id],
      });
      const row = rowRes.rows[0];
      if (!row) {
        sendJson(res, 404, { error: "Image not found" });
        return;
      }

      const lfmHash = row.lastfm_hash ? String(row.lastfm_hash).toLowerCase() : null;
      await db.execute({
        sql: `UPDATE artist_images SET is_blacklisted = 0 WHERE id = ?`,
        args: [id],
      });
      if (lfmHash) {
        await db.execute({
          sql: `DELETE FROM blacklisted_hashes WHERE hash = ?`,
          args: [lfmHash],
        });
      }
      invalidateArtistMemCache(String(row.artist_key));
      sendJson(res, 200, { ok: true, id, lfmHash });
      return;
    }

    // POST /api/images/update-url — edit cached_url / migrate direct Last.fm URL to wsrv.nl
    if (method === "POST" && pathname === "/api/images/update-url") {
      const body = await readJsonBody(req);
      const id = Number(body.id);
      const newUrl = String(body.url ?? "").trim();
      const wrapWsrv = Boolean(body.wrapWsrv);

      if (!Number.isFinite(id) || id <= 0 || !/^https?:\/\//i.test(newUrl)) {
        sendJson(res, 400, { error: "Valid id and http(s) url required" });
        return;
      }

      const rowRes = await db.execute({
        sql: `SELECT artist_key FROM artist_images WHERE id = ? LIMIT 1`,
        args: [id],
      });
      if (!rowRes.rows[0]) {
        sendJson(res, 404, { error: "Image not found" });
        return;
      }

      const finalCached = wrapWsrv ? toWsrvSquare(newUrl) : newUrl;
      const lfmHash = extractLastFmHash(newUrl);
      await db.execute({
        sql: `UPDATE artist_images SET cached_url = ?, lastfm_hash = COALESCE(?, lastfm_hash) WHERE id = ?`,
        args: [finalCached, lfmHash, id],
      });
      invalidateArtistMemCache(String(rowRes.rows[0].artist_key));
      sendJson(res, 200, { ok: true, id, cachedUrl: finalCached });
      return;
    }

    // POST /api/artist/refresh — re-fetch pool for an artist (respects blacklist)
    if (method === "POST" && pathname === "/api/artist/refresh") {
      const body = await readJsonBody(req);
      const artistName = String(body.artistName ?? "").trim();
      const spotifyArtistId = body.spotifyArtistId
        ? String(body.spotifyArtistId).trim()
        : null;
      if (!artistName) {
        sendJson(res, 400, { error: "artistName is required" });
        return;
      }

      invalidateArtistMemCache(artistName);
      const urls = await fetchAndStorePool(artistName, "Admin", {
        spotifyArtistId,
      });
      sendJson(res, 200, { ok: true, artistName, foundCount: urls.length, urls });
      return;
    }

    // POST /api/artist/check-dead — HEAD/GET check every active image URL for an artist
    if (method === "POST" && pathname === "/api/artist/check-dead") {
      const body = await readJsonBody(req);
      const artistKey = normalizeArtistKey(String(body.artistKey ?? ""));
      if (!artistKey) {
        sendJson(res, 400, { error: "artistKey is required" });
        return;
      }

      const imgs = await db.execute({
        sql: `SELECT id, cached_url, original_url FROM artist_images WHERE artist_key = ? AND is_blacklisted = 0`,
        args: [artistKey],
      });

      const results = await Promise.all(
        imgs.rows.map(async (r) => {
          const id = Number(r.id);
          const checkUrl = String(r.cached_url || r.original_url);
          const status = await checkUrlStatus(checkUrl);
          return { id, url: checkUrl, ...status };
        })
      );

      const nowSec = Math.floor(Date.now() / 1000);
      await db.execute({
        sql: `UPDATE artist_images SET last_checked_at = ? WHERE artist_key = ?`,
        args: [nowSec, artistKey],
      });

      const deadCount = results.filter((r) => !r.ok).length;
      sendJson(res, 200, { ok: true, total: results.length, deadCount, results });
      return;
    }

    // GET /api/bannermini/status — read active/pending manual bannermini override
    if (method === "GET" && pathname === "/api/bannermini/status") {
      const override = await getBannerMiniOverride();
      sendJson(res, 200, { override });
      return;
    }

    // POST /api/bannermini/patch — pin an artist image as manual bannermini override
    // Worker picks it up within ~5s, locks it to the current song (Now Playing / repeat / Last Played),
    // and automatically expires it when the song changes.
    if (method === "POST" && pathname === "/api/bannermini/patch") {
      const body = await readJsonBody(req);
      let artistKey = normalizeArtistKey(String(body.artistKey ?? body.artistName ?? ""));
      let targetUrl = String(body.url ?? "").trim();

      const id = Number(body.id);
      if (Number.isFinite(id) && id > 0) {
        const rowRes = await db.execute({
          sql: `SELECT artist_key, cached_url, original_url FROM artist_images WHERE id = ? LIMIT 1`,
          args: [id],
        });
        const row = rowRes.rows[0];
        if (!row) {
          sendJson(res, 404, { error: "Image not found" });
          return;
        }
        artistKey = String(row.artist_key);
        targetUrl = String(row.cached_url || row.original_url || "").trim();
      }

      if (!/^https?:\/\//i.test(targetUrl)) {
        sendJson(res, 400, { error: "Valid http(s) image url or image id is required" });
        return;
      }

      const check = await checkUrlStatus(targetUrl);
      if (!check.ok) {
        const detail = check.error || `HTTP ${check.status}`;
        sendJson(res, 400, {
          error: `Image URL failed health check (${detail}) — not patched`,
        });
        return;
      }

      const override = await setBannerMiniOverride(artistKey || "manual", targetUrl);
      sendJson(res, 200, { ok: true, override });
      return;
    }

    // POST /api/bannermini/clear — clear manual bannermini override (return to auto pool)
    if (method === "POST" && pathname === "/api/bannermini/clear") {
      await clearBannerMiniOverride();
      sendJson(res, 200, { ok: true });
      return;
    }

    // GET /api/blacklist — list blacklisted hashes
    if (method === "GET" && pathname === "/api/blacklist") {
      const rows = await db.execute(
        `SELECT hash, reason, created_at FROM blacklisted_hashes ORDER BY created_at DESC`
      );
      sendJson(res, 200, {
        items: rows.rows.map((r) => ({
          hash: String(r.hash),
          reason: r.reason ? String(r.reason) : "",
          createdAt: Number(r.created_at ?? 0),
        })),
      });
      return;
    }

    // POST /api/blacklist/remove — remove a hash from blacklisted_hashes
    if (method === "POST" && pathname === "/api/blacklist/remove") {
      const body = await readJsonBody(req);
      const hash = String(body.hash ?? "").trim().toLowerCase();
      if (!hash) {
        sendJson(res, 400, { error: "hash required" });
        return;
      }
      await db.batch(
        [
          { sql: `DELETE FROM blacklisted_hashes WHERE hash = ?`, args: [hash] },
          { sql: `UPDATE artist_images SET is_blacklisted = 0 WHERE lastfm_hash = ?`, args: [hash] },
        ],
        "write"
      );
      sendJson(res, 200, { ok: true, hash });
      return;
    }

    sendJson(res, 404, { error: "Unknown API route" });
    return;
  }

  res.writeHead(404).end("Not found");
}

async function main(): Promise<void> {
  await initDb();

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error("[Admin] Request error:", err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: (err as Error)?.message ?? "Internal error" });
      }
    });
  });

  server.listen(PORT, HOST, () => {
    console.log("=".repeat(58));
    console.log("   WidgetFM Local Web Admin (Opsi A)");
    console.log(
      `   Database : ${TURSO_DATABASE_URL.startsWith("file:") ? TURSO_DATABASE_URL : "Turso (libsql)"}`
    );
    console.log(`   Local    : http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`);
    if (!IS_LOOPBACK) {
      const lans = getLanIps();
      for (const ip of lans) {
        console.log(`   LAN      : http://${ip}:${PORT}/?token=<ADMIN_TOKEN>`);
      }
      console.log("   Auth     : REQUIRED (ADMIN_TOKEN active)");
    } else {
      console.log(`   Auth     : ${ADMIN_TOKEN ? "ADMIN_TOKEN active" : "localhost only (no token)"}`);
    }
    console.log("=".repeat(58));
  });

  process.on("SIGINT", () => {
    console.log("\n[Admin] Shutting down...");
    server.close(() => {
      getDb().close();
      process.exit(0);
    });
  });
}

main().catch((err) => {
  console.error("[Admin] Startup error:", err);
  process.exit(1);
});

