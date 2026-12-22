// Client-side check of a stream or video link (api-contract.md § 3.1). The server is
// authoritative; this only gives instant feedback. Hosts match without case after trimming
// whitespace; a YouTube ID keeps its case.

const VOD_PATTERN =
  /^(?:(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/videos\/([0-9]+)\/?(?:[?#].*)?|([0-9]+))$/i;

// A YouTube video (#376): watch, youtu.be and live links, and the stored `yt-<id>` form.
const YOUTUBE_ID = "([A-Za-z0-9_-]{11})";
const YOUTUBE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    String.raw`^(?:https?://)?(?:(?:www|m|music)\.)?youtube\.com/watch/?\?(?:[^#]*&)?v=${YOUTUBE_ID}(?:[&#].*)?$`,
    "i",
  ),
  new RegExp(
    String.raw`^(?:https?://)?youtu\.be/${YOUTUBE_ID}/?(?:[?#].*)?$`,
    "i",
  ),
  new RegExp(
    String.raw`^(?:https?://)?(?:(?:www|m)\.)?youtube\.com/live/${YOUTUBE_ID}/?(?:[?#].*)?$`,
    "i",
  ),
  new RegExp(`^yt-${YOUTUBE_ID}$`),
];
const YOUTUBE_SHORTS =
  /^(?:https?:\/\/)?(?:(?:www|m)\.)?youtube\.com\/shorts\//i;

/** A YouTube video's ID: `yt-` and its 11-character YouTube ID (#376). */
export const YOUTUBE_PREFIX = "yt-";

/**
 * The video ID in a Twitch VOD link or bare ID (its digits), or in a YouTube link
 * (`yt-<YouTube ID>`), or `null` if it isn't one.
 */
export function parseVod(text: string): string | null {
  const trimmed = text.trim();
  const match = VOD_PATTERN.exec(trimmed);
  if (match) return match[1] ?? match[2] ?? null;
  for (const pattern of YOUTUBE_PATTERNS) {
    const youtube = pattern.exec(trimmed);
    if (youtube?.[1]) return `${YOUTUBE_PREFIX}${youtube[1]}`;
  }
  return null;
}

/** Whether `videoId` is a YouTube video's (`yt-<id>`), not a Twitch VOD's. */
export function isYouTubeVideoId(videoId: string | null | undefined): boolean {
  return typeof videoId === "string" && /^yt-[A-Za-z0-9_-]{11}$/.test(videoId);
}

/**
 * Fallback name before a video's title is known: `"YouTube video <id>"` without the `yt-` prefix,
 * or `"VOD <id>"`.
 */
export function videoFallbackTitle(videoId: string): string {
  return isYouTubeVideoId(videoId)
    ? `YouTube video ${videoId.slice(YOUTUBE_PREFIX.length)}`
    : `VOD ${videoId}`;
}

/** The page to watch a video on: its YouTube page or its Twitch VOD page. */
export function videoPageUrl(videoId: string): string {
  return isYouTubeVideoId(videoId)
    ? `https://www.youtube.com/watch?v=${videoId.slice(YOUTUBE_PREFIX.length)}`
    : `https://www.twitch.tv/videos/${videoId}`;
}

/** Where a video can be watched: its page and the site's name, or null for a made-up ID. */
export function watchPage(
  videoId: string | null | undefined,
): { url: string; site: "Twitch" | "YouTube" } | null {
  if (isYouTubeVideoId(videoId)) {
    return { url: videoPageUrl(videoId as string), site: "YouTube" };
  }
  if (typeof videoId === "string" && /^\d+$/.test(videoId)) {
    return { url: videoPageUrl(videoId), site: "Twitch" };
  }
  return null;
}

/** Message the server sends for `invalid_vod_link` (§ 3.6). */
export const INVALID_VOD_MESSAGE =
  "That isn't a stream or video link. Paste a Twitch VOD link (twitch.tv/videos/<id>) or a YouTube video link.";

/** The server's message for a YouTube Shorts link (§ 3.6). */
export const YOUTUBE_SHORTS_MESSAGE =
  "YouTube Shorts aren't supported: they're already short clips. Paste a longer YouTube video or a Twitch VOD.";

const EMPTY_VOD_MESSAGE =
  "Paste a Twitch VOD link, like twitch.tv/videos/2345678901, or a YouTube video link.";

export const CLIP_LINK_MESSAGE =
  "That's a clip link. Paste the VOD it came from — twitch.tv/videos/<id> — or just the numeric ID.";

const CHANNEL_PAGE_MESSAGE =
  "That's a channel page. Open a past broadcast and copy its twitch.tv/videos/<id> link, or paste the numeric ID.";

export const PLAYER_EMBED_MESSAGE =
  "That's a Twitch player embed. Paste the VOD link (twitch.tv/videos/<id>) or just the numeric ID.";

/** A YouTube link that isn't one video: a channel, a playlist, a search. */
export const YOUTUBE_NOT_VIDEO_MESSAGE =
  "That YouTube link isn't a single video. Paste a video's link, like youtube.com/watch?v=… or youtu.be/….";

/** Placeholder shapes shown on the start form. They are not a VOD the user chose. */
export const VOD_FORMAT_EXAMPLES = [
  "https://www.twitch.tv/videos/2345678901",
  "twitch.tv/videos/2345678901",
  "2345678901",
] as const;

/** True when the field still holds one of `VOD_FORMAT_EXAMPLES`, unchanged. */
export function isVodFormatExample(text: string): boolean {
  const trimmed = text.trim();
  return (VOD_FORMAT_EXAMPLES as readonly string[]).includes(trimmed);
}

function httpUrl(text: string): URL | null {
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(text)
    ? text
    : `https://${text}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

function siteHost(url: URL): string {
  return url.hostname.replace(/^www\./i, "").toLowerCase();
}

const TWITCH_NON_CHANNEL_ROUTES = new Set([
  "videos",
  "directory",
  "search",
  "settings",
  "downloads",
  "p",
]);

const TWITCH_CHANNEL_TABS = new Set([
  "videos",
  "clips",
  "about",
  "schedule",
  "home",
]);

/**
 * Instant feedback for the start form. `null` when `parseVod` accepts the text. The server
 * remains authoritative and still answers with `INVALID_VOD_MESSAGE` for anything it rejects.
 */
export function vodInputMessage(text: string): string | null {
  const trimmed = text.trim();
  if (parseVod(trimmed) !== null) return null;
  if (trimmed === "") return EMPTY_VOD_MESSAGE;

  const url = httpUrl(trimmed);
  if (!url) return INVALID_VOD_MESSAGE;
  const host = siteHost(url);
  const path = url.pathname;
  const isTwitchHost = host === "twitch.tv" || host === "m.twitch.tv";

  if (host === "clips.twitch.tv" || (isTwitchHost && /\/clip\//i.test(path))) {
    return CLIP_LINK_MESSAGE;
  }
  if (YOUTUBE_SHORTS.test(trimmed)) return YOUTUBE_SHORTS_MESSAGE;
  if (
    host === "youtu.be" ||
    host === "youtube.com" ||
    host.endsWith(".youtube.com")
  ) {
    return YOUTUBE_NOT_VIDEO_MESSAGE;
  }
  if (host === "player.twitch.tv") return PLAYER_EMBED_MESSAGE;
  if (isTwitchHost) {
    const segments = path.split("/").filter(Boolean);
    const first = segments[0]?.toLowerCase();
    const second = segments[1]?.toLowerCase();
    const isChannelPath =
      first !== undefined &&
      !TWITCH_NON_CHANNEL_ROUTES.has(first) &&
      (segments.length === 1 ||
        (segments.length === 2 &&
          second !== undefined &&
          TWITCH_CHANNEL_TABS.has(second)));
    if (isChannelPath) return CHANNEL_PAGE_MESSAGE;
  }
  return INVALID_VOD_MESSAGE;
}

/** A path the server could treat as absolute: `/…` on macOS and Linux, `C:\…` or `\\server\…` on Windows. */
export function looksAbsolute(path: string): boolean {
  const p = path.trim();
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

export const SUPPORTED_VIDEO_EXTENSIONS = [
  ".mp4",
  ".mkv",
  ".ts",
  ".mts",
  ".m2ts",
  ".mov",
  ".webm",
  ".flv",
  ".m4v",
  ".avi",
  ".mpg",
  ".mpeg",
  ".wmv",
  ".ogv",
] as const;

export const VIDEO_FILE_ACCEPT = `${SUPPORTED_VIDEO_EXTENSIONS.join(",")},video/*`;

/** True when `filename` ends with a supported video container extension. */
export function hasSupportedVideoExtension(filename: string): boolean {
  const dot = filename.trim().lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = filename.trim().slice(dot).toLowerCase();
  return (SUPPORTED_VIDEO_EXTENSIONS as readonly string[]).includes(ext);
}
