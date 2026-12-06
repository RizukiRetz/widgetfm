import { fetchWithTimeout } from "../http.js";

const LANYARD_API = "https://api.lanyard.rest/v1/users";

export interface LanyardPresence {
  artUrl: string | null;
  album: string | null;
  song: string | null;
  artist: string | null;
  trackId: string | null;
  startTs: number | null;
}

/**
 * Fetch real-time 'Listening to Spotify' Discord presence via Lanyard API.
 * Includes stale-presence guard on spotify.timestamps.end (>5s past end = stale).
 */
export async function getLanyardPresence(
  userId: string
): Promise<LanyardPresence | null> {
  if (!userId) return null;

  try {
    const res = await fetchWithTimeout(`${LANYARD_API}/${encodeURIComponent(userId)}`, {}, 5_000);
    if (!res.ok) return null;

    const data = (await res.json()) as any;
    if (!data?.success) return null;

    const payload = data.data ?? {};
    if (payload.discord_status === "offline") return null;
    if (!payload.listening_to_spotify) return null;

    const sp = payload.spotify;
    if (!sp) return null;

    // Stale-presence guard (§4.3): track whose end timestamp elapsed >5s ago is stale
    const endTs = sp.timestamps?.end;
    if (typeof endTs === "number" && endTs > 0 && endTs < Date.now() - 5_000) {
      return null;
    }

    const artUrl = typeof sp.album_art_url === "string" && sp.album_art_url ? sp.album_art_url : null;
    const album = typeof sp.album === "string" && sp.album.trim() ? sp.album.trim() : null;
    const song = typeof sp.song === "string" && sp.song.trim() ? sp.song.trim() : null;
    const trackId = typeof sp.track_id === "string" && sp.track_id.trim() ? sp.track_id.trim() : null;

    // Lanyard joins collab artists with "; " → replace with ", "
    const rawArtist = typeof sp.artist === "string" ? sp.artist.trim() : "";
    const artist = rawArtist
      ? rawArtist
          .split(";")
          .map((p: string) => p.trim())
          .filter(Boolean)
          .join(", ")
      : null;

    const startTs =
      typeof sp.timestamps?.start === "number" && sp.timestamps.start > 0
        ? sp.timestamps.start
        : null;

    if (!song) return null;
    return { artUrl, album, song, artist, trackId, startTs };
  } catch (err) {
    console.warn(`[Lanyard] Error: ${(err as Error)?.message ?? err}`);
    return null;
  }
}
