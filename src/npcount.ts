import { NPCOUNT_SPLIT_LINES, NPCOUNT_TOTAL_MAX_LEN } from "./config.js";

// Strips [Explicit] and (Explicit) tags from album titles.
export const EXPLICIT_RE = /\s*[\[(]Explicit[\])]\s*/gi;

// Strips release-type suffixes appended to album names for singles/editions.
const SINGLE_SUFFIX_RE =
  /\s*[-\u2013\u2014]\s*(?:Single|EP|Live|Acoustic|Remix(?:es)?|Deluxe(?:\s+Edition)?|(?:Anniversary\s+)?Edition|Version)\s*$/i;

export function stripExplicit(s: string | null | undefined): string {
  if (!s) return "";
  return s.replace(EXPLICIT_RE, "").trim();
}

export function normalizeTitle(s: string): string {
  return s
    .replace(/\u2019/g, "'")
    .replace(/\u2018/g, "'")
    .replace(/\u201c/g, '"')
    .replace(/\u201d/g, '"')
    .toLowerCase();
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * Build the npcount subtitle string (1:1 port of format_npcount in upstats.py).
 */
export function formatNpCount(
  count: number,
  albumTitle: string | null | undefined,
  trackName: string
): string {
  const countStr =
    count === 0
      ? "1st Play"
      : `${formatCount(count)} ${count === 1 ? "Play" : "Plays"}`;

  let cleanAlbum = albumTitle ? albumTitle.replace(SINGLE_SUFFIX_RE, "").trim() : "";
  if (!cleanAlbum || normalizeTitle(cleanAlbum) === normalizeTitle(trackName)) {
    return countStr;
  }

  if (NPCOUNT_SPLIT_LINES) {
    const MAX_ALBUM_SPLIT = 30;
    const display =
      cleanAlbum.length > MAX_ALBUM_SPLIT
        ? `${cleanAlbum.slice(0, MAX_ALBUM_SPLIT - 3)}...`
        : cleanAlbum;
    return `${countStr}\n${display}`;
  }

  const separator = " • ";
  const budget = NPCOUNT_TOTAL_MAX_LEN - countStr.length - separator.length;
  if (budget < 4) return countStr;

  const display =
    cleanAlbum.length > budget
      ? `${cleanAlbum.slice(0, budget - 3)}...`
      : cleanAlbum;
  return `${countStr}${separator}${display}`;
}
