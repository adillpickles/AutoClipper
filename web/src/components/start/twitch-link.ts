// What the start page's one link box was given (#306): a VOD (link or numeric ID) or a YouTube
// video (#376) continues to the setup page, a channel (a Twitch link or login, a YouTube link or
// @handle) opens the Channels page and tracks it. The server is authoritative for both
// (api-contract.md § 3.1 and § 9.7); this gives instant feedback.

import { parseChannel } from "@/lib/api/channel";
import {
  CLIP_LINK_MESSAGE,
  parseVod,
  PLAYER_EMBED_MESSAGE,
  vodInputMessage,
  YOUTUBE_NOT_VIDEO_MESSAGE,
  YOUTUBE_SHORTS_MESSAGE,
} from "@/lib/api/vod";

/** The VOD check's messages that also hold for the link box (the rest assume a VOD). */
const SPECIFIC_MESSAGES: ReadonlySet<string> = new Set([
  CLIP_LINK_MESSAGE,
  PLAYER_EMBED_MESSAGE,
  YOUTUBE_NOT_VIDEO_MESSAGE,
  YOUTUBE_SHORTS_MESSAGE,
]);

export type TwitchLink =
  { kind: "vod"; videoId: string } | { kind: "channel"; channel: string };

/** A VOD first (a bare number is a VOD ID), then a channel; null when it's neither. */
export function parseTwitchLink(text: string): TwitchLink | null {
  const videoId = parseVod(text);
  if (videoId !== null) return { kind: "vod", videoId };
  const channel = parseChannel(text);
  if (channel !== null) return { kind: "channel", channel };
  return null;
}

/** Shown for anything that is neither a VOD nor a channel and has no more specific message. */
export const TWITCH_LINK_MESSAGE =
  "That isn't a stream, video or channel link. Paste a VOD link (twitch.tv/videos/…), a YouTube video link or a channel (twitch.tv/name or youtube.com/@name).";

const EMPTY_MESSAGE =
  "Paste a Twitch VOD or YouTube video link to analyze it, or a channel link to track the channel.";

/**
 * What's wrong with the box's text, or null when `parseTwitchLink` accepts it. A clip link, a
 * player embed or another site gets the VOD check's specific message.
 */
export function twitchLinkMessage(text: string): string | null {
  if (parseTwitchLink(text) !== null) return null;
  if (text.trim() === "") return EMPTY_MESSAGE;
  const specific = vodInputMessage(text);
  // The VOD check's generic "isn't a VOD link" would hide that channels work too.
  return specific && SPECIFIC_MESSAGES.has(specific)
    ? specific
    : TWITCH_LINK_MESSAGE;
}
