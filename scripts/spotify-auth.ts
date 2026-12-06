/**
 * One-time Spotify OAuth helper (TypeScript port of spotify_auth.py).
 * Starts a temporary localhost server on port 8888, opens Spotify authorization,
 * exchanges the callback code for a refresh token, and saves it to .env.
 *
 * Run: npm run spotify-auth
 */
import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { exec } from "node:child_process";

const PORT = 8888;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
const SCOPES = [
  "user-read-currently-playing",
  "user-read-playback-state",
  "user-library-read",
  "user-read-recently-played",
].join(" ");

const CLIENT_ID = (process.env.SPOTIFY_CLIENT_ID ?? "").trim();
const CLIENT_SECRET = (process.env.SPOTIFY_CLIENT_SECRET ?? "").trim();

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Error: SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET must be set in .env");
  process.exit(1);
}

function saveEnvKey(envPath: string, key: string, value: string): void {
  const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf-8") : "";
  const regex = new RegExp(`^${key}=.*$`, "m");
  const line = `${key}="${value}"`;
  const next = regex.test(content)
    ? content.replace(regex, line)
    : `${content.replace(/\s*$/, "")}\n${line}\n`;
  fs.writeFileSync(envPath, next, "utf-8");
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === "win32"
      ? `start "" "${url}"`
      : process.platform === "darwin"
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd);
}

const authUrl =
  `https://accounts.spotify.com/authorize?` +
  new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
  }).toString();

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  if (reqUrl.pathname !== "/callback") {
    res.writeHead(404).end("Not found");
    return;
  }

  const code = reqUrl.searchParams.get("code");
  const error = reqUrl.searchParams.get("error");

  if (error || !code) {
    res.writeHead(400).end(`Authorization failed: ${error ?? "missing code"}`);
    server.close();
    process.exit(1);
  }

  const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
  const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
    }),
  });

  if (!tokenRes.ok) {
    const txt = await tokenRes.text();
    res.writeHead(500).end(`Token exchange failed: ${txt}`);
    server.close();
    process.exit(1);
  }

  const data = (await tokenRes.json()) as { refresh_token?: string };
  if (!data.refresh_token) {
    res.writeHead(500).end("No refresh_token returned by Spotify.");
    server.close();
    process.exit(1);
  }

  const envPath = path.resolve(process.cwd(), ".env");
  saveEnvKey(envPath, "SPOTIFY_REFRESH_TOKEN", data.refresh_token);

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<h2>Spotify auth successful! You can close this tab.</h2>");
  console.log("[SpotifyAuth] SPOTIFY_REFRESH_TOKEN saved to .env");
  server.close(() => process.exit(0));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[SpotifyAuth] Listening on ${REDIRECT_URI}`);
  console.log(`[SpotifyAuth] Opening browser... If it doesn't open, visit:\n${authUrl}`);
  openBrowser(authUrl);
});
