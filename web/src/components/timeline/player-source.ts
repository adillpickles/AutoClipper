// What the timeline's large player plays (#309), as a pure decision so every case is testable.
//
// - A preview file that covers the whole VOD (a local file, an upload, or mock mode's sample
//   video) plays the whole stream from the server: no third-party player, works offline.
// - Otherwise a real analysis plays the VOD in Twitch's embedded player, once the first preview
//   answer has shown there is no whole-VOD file (so the player doesn't switch sources after it
//   started).
// - When Twitch can't be used (mock data, offline, the script failed, the VOD didn't open), the
//   preview files around each top moment play instead, with one plain line saying why.
//
// Mock data (the browser mock or a `--jobs mock` server) never loads Twitch: its VOD IDs are made
// up, and tests must not load third-party scripts.

import { coversWholeVod, type PreviewSource } from "./use-preview-media";

/** Who answers the app's requests: `pending` until known. */
export type Runner =
  "pending" | "browser-mock" | "server-mock" | "pipeline" | "unreachable";

/** How the Twitch player is doing, once it was asked for. */
export type TwitchStatus = "idle" | "loading" | "ready" | "failed" | "timeout";

export type PlayerMode =
  /** Still finding out what can play. */
  | { kind: "pending" }
  /** The whole VOD in Twitch's player. */
  | { kind: "twitch"; videoId: string }
  /** Preview files from the server; `note` says why the full VOD isn't playing, if it isn't. */
  | { kind: "file"; note: string | null }
  /** Nothing can play; `note` says why. */
  | { kind: "none"; note: string };

export const MOCK_NOTE =
  "Sample data: a test video stands in for the stream, so the Twitch VOD isn't loaded.";

/** Why Twitch isn't playing, ending in what plays instead. */
function why(reason: string, hasMoments: boolean): string {
  return hasMoments
    ? `${reason}, so only the video around each top moment plays here.`
    : `${reason}, so there's no video to play here.`;
}

export const TWITCH_REASONS = {
  offline: "You're offline",
  failed: "Twitch's player didn't load",
  timeout:
    "Twitch didn't open this VOD (it may be deleted, expired or subscriber-only)",
  noVideoId: "Couldn't look up this VOD on Twitch",
  unreachable: "The server didn't answer",
} as const;

export function playerMode({
  runner,
  videoId,
  videoIdPending = false,
  online,
  twitch,
  sources,
  previewsAnswered,
  durationS,
}: {
  runner: Runner;
  /** The VOD's Twitch video ID, `null` while it's looked up or when that failed. */
  videoId: string | null;
  /** Whether the video ID is still being looked up. */
  videoIdPending?: boolean;
  /** `navigator.onLine`. */
  online: boolean;
  twitch: TwitchStatus;
  sources: readonly PreviewSource[];
  /** Whether the server has answered about at least one moment's preview. */
  previewsAnswered: boolean;
  durationS: number;
}): PlayerMode {
  if (runner === "pending") return { kind: "pending" };
  const whole = sources.some((s) => coversWholeVod(s, durationS));
  const hasMoments = sources.length > 0;

  if (runner === "browser-mock" || runner === "server-mock") {
    if (hasMoments) return { kind: "file", note: MOCK_NOTE };
    if (!previewsAnswered) return { kind: "pending" };
    return {
      kind: "none",
      note: "Sample data: this example has no video to play.",
    };
  }

  // Twitch already showing: keep it, whatever previews arrive later.
  if (
    runner === "pipeline" &&
    online &&
    videoId &&
    (twitch === "loading" || twitch === "ready")
  ) {
    return { kind: "twitch", videoId };
  }

  // A real analysis: a whole-VOD file plays the full stream without Twitch.
  if (whole) return { kind: "file", note: null };

  let reason: string | null = null;
  if (runner === "unreachable") reason = TWITCH_REASONS.unreachable;
  else if (!online) reason = TWITCH_REASONS.offline;
  else if (twitch === "failed") reason = TWITCH_REASONS.failed;
  else if (twitch === "timeout") reason = TWITCH_REASONS.timeout;

  if (reason === null) {
    if (!previewsAnswered || (videoId === null && videoIdPending)) {
      return { kind: "pending" };
    }
    if (videoId) return { kind: "twitch", videoId };
    reason = TWITCH_REASONS.noVideoId;
  }

  if (hasMoments) return { kind: "file", note: why(reason, true) };
  if (!previewsAnswered) return { kind: "pending" };
  return { kind: "none", note: why(reason, false) };
}
