// Client-side check of a Twitch channel URL or login, or a YouTube channel URL or @handle
// (api-contract.md § 9.7). The server is authoritative; this gives instant feedback before
// making a network request.

import { YOUTUBE_CHANNEL_PREFIX } from "@/lib/api/job-channels";
import type { ChannelInfo } from "@/lib/api/types";
import { isYouTubeVideoId, parseVod } from "@/lib/api/vod";

const CHANNEL_LOGIN_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_]{0,24})$/;
const CHANNEL_URL_PATTERN =
  /^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9][A-Za-z0-9_]{0,24})(?:\/(?:videos|home|about|schedule|clips))?\/?(?:[?#].*)?$/i;

const TWITCH_RESERVED_PATHS = new Set([
  "clips",
  "directory",
  "downloads",
  "drops",
  "inventory",
  "jobs",
  "login",
  "moderator",
  "p",
  "popout",
  "prime",
  "search",
  "settings",
  "signup",
  "subscriptions",
  "turbo",
  "u",
  "user",
  "videos",
  "wallet",
]);

const YOUTUBE_CHANNEL_URL =
  /^(?:https?:\/\/)?(?:(?:www|m)\.)?youtube\.com\/([^?#]+)/i;
const YOUTUBE_CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
// Handles and custom names aren't only ASCII, so this leaves out what can't be in one.
const YOUTUBE_CHANNEL_NAME =
  /^[^\s\x00-\x1f\x7f\ufffd/\\?#@%&:;,<>"'`]{1,100}$/;

/** Server message for `invalid_channel` (§ 9.7). */
export const INVALID_CHANNEL_MESSAGE =
  "That isn't a Twitch or YouTube channel. Paste a link like twitch.tv/<name> or youtube.com/@<name>, a Twitch name or a YouTube @handle.";

const EMPTY_CHANNEL_MESSAGE =
  "Paste a Twitch channel link or name, or a YouTube channel link or @handle.";

const VOD_LINK_MESSAGE =
  "That's a VOD link or ID, not a channel. Paste a channel link like twitch.tv/<name>, or analyze a single VOD from the home page.";

const VIDEO_LINK_MESSAGE =
  "That's a video link, not a channel. Paste a channel link like youtube.com/@<name>, or analyze a single video from the home page.";

const CLIP_LINK_MESSAGE =
  "That's a clip link, not a channel. Paste the streamer's channel link (twitch.tv/<name>) or login.";

const YOUTUBE_LINK_MESSAGE =
  "That YouTube link isn't a channel. Paste a channel link like youtube.com/@<name>, or its @handle.";

function isAllDigits(value: string): boolean {
  return /^[0-9]+$/.test(value);
}

function decoded(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? "");
  } catch {
    return "";
  }
}

/**
 * The YouTube channel `text` names: `yt:UC…` (its key) when it gives the channel's ID, else
 * `@handle` or a link without its `https://www.`, which the server looks up.
 */
function parseYouTubeChannel(text: string): string | null {
  if (text.startsWith(YOUTUBE_CHANNEL_PREFIX)) {
    const id = text.slice(YOUTUBE_CHANNEL_PREFIX.length);
    return YOUTUBE_CHANNEL_ID.test(id) ? text : null;
  }
  if (text.startsWith("@")) {
    const handle = text.slice(1).toLowerCase();
    return YOUTUBE_CHANNEL_NAME.test(handle) &&
      !TWITCH_RESERVED_PATHS.has(handle)
      ? `@${handle}`
      : null;
  }
  const match = YOUTUBE_CHANNEL_URL.exec(text);
  if (!match) return null;
  const segments = match[1].split("/");
  const first = decoded(segments[0]);
  const name = decoded(segments[1]);
  if (first.startsWith("@")) {
    const handle = first.slice(1).toLowerCase();
    if (!YOUTUBE_CHANNEL_NAME.test(handle)) return null;
    // `@videos` alone is refused, so such a handle keeps its link.
    return TWITCH_RESERVED_PATHS.has(handle)
      ? `youtube.com/@${handle}`
      : `@${handle}`;
  }
  const kind = first.toLowerCase();
  if (kind === "channel") {
    return YOUTUBE_CHANNEL_ID.test(name)
      ? `${YOUTUBE_CHANNEL_PREFIX}${name}`
      : null;
  }
  if (kind === "c" || kind === "user") {
    return YOUTUBE_CHANNEL_NAME.test(name)
      ? `youtube.com/${kind}/${encodeURIComponent(name)}`
      : null;
  }
  return null;
}

/** Whether a tracked channel's key is a YouTube channel's (`yt:UC…`), not a Twitch login. */
export function isYouTubeChannel(key: string): boolean {
  return key.startsWith(YOUTUBE_CHANNEL_PREFIX);
}

/**
 * What the app knows a listed channel by: a Twitch channel's lowercase login, a YouTube
 * channel's `yt:` and its ID (as the Library's `channel` filter, § 3.7), so a handle never
 * matches a login.
 */
export function channelInfoKey(
  channel: Pick<ChannelInfo, "login"> &
    Partial<Pick<ChannelInfo, "platform" | "broadcaster_id">>,
): string {
  return channel.platform === "youtube"
    ? `${YOUTUBE_CHANNEL_PREFIX}${channel.broadcaster_id}`
    : channel.login.trim().toLowerCase();
}

/** A channel as a person would type it: a `yt:` key becomes the channel's link. */
export function channelText(channel: string): string {
  return isYouTubeChannel(channel)
    ? `youtube.com/channel/${channel.slice(YOUTUBE_CHANNEL_PREFIX.length)}`
    : channel;
}

/**
 * The channel a link or name stands for, or `null`: a Twitch channel's lowercase login, or a
 * YouTube channel (`yt:UC…`, `@handle`, `youtube.com/c/<name>` or `youtube.com/user/<name>`).
 * A bare name is a Twitch login; with `@` it's a YouTube handle.
 */
export function parseChannel(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const youtube = parseYouTubeChannel(trimmed);
  if (youtube !== null) return youtube;

  const urlMatch = CHANNEL_URL_PATTERN.exec(trimmed);
  if (urlMatch) {
    const login = urlMatch[1].toLowerCase();
    if (TWITCH_RESERVED_PATHS.has(login) || isAllDigits(login)) return null;
    return login;
  }

  const loginMatch = CHANNEL_LOGIN_PATTERN.exec(trimmed);
  if (loginMatch) {
    const login = loginMatch[1].toLowerCase();
    if (TWITCH_RESERVED_PATHS.has(login) || isAllDigits(login)) return null;
    return login;
  }

  return null;
}

function tryHttpUrl(text: string): URL | null {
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

/** Instant validation message for the channel input; `null` when `parseChannel` accepts it. */
export function channelInputMessage(text: string): string | null {
  const trimmed = text.trim();
  if (parseChannel(trimmed) !== null) return null;
  if (trimmed === "") return EMPTY_CHANNEL_MESSAGE;
  const videoId = parseVod(trimmed);
  if (videoId !== null) {
    return isYouTubeVideoId(videoId) ? VIDEO_LINK_MESSAGE : VOD_LINK_MESSAGE;
  }

  const url = tryHttpUrl(trimmed);
  if (url) {
    const host = url.hostname.replace(/^www\./i, "").toLowerCase();
    const isTwitchHost = host === "twitch.tv" || host === "m.twitch.tv";
    if (
      host === "clips.twitch.tv" ||
      (isTwitchHost && /\/clip\//i.test(url.pathname))
    ) {
      return CLIP_LINK_MESSAGE;
    }
    if (
      host === "youtube.com" ||
      host === "youtu.be" ||
      host.endsWith(".youtube.com")
    ) {
      return YOUTUBE_LINK_MESSAGE;
    }
  }
  return INVALID_CHANNEL_MESSAGE;
}
