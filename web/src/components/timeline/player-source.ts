// What the timeline's large player plays (#309), as a pure decision so every case is testable.
//
// - A job given a video file on the server (`video_path`) plays that file once the server offers
//   it as a whole-VOD preview: no third-party player, works offline. Mock mode's sample video
//   plays the same way.
// - Otherwise a real analysis plays the VOD in Twitch's embedded player. It doesn't ask the
//   server for the moments' media first: for a VOD the server downloads, asking would start a
//   download nobody watches.
// - When Twitch can't be used (offline, the script failed, the VOD didn't open, the job couldn't
//   be looked up), the preview files around each top moment play instead, with one plain line
//   saying why. Only then are they asked for (`wantsPreviews`).
// - If nothing has been decided after `PLAYER_PENDING_TIMEOUT_MS`, it stops waiting (`gaveUp`)
//   and says what it has; "Try again" starts over.
// - A YouTube video (#376) only ever plays from the copy its analysis downloaded. While the
//   server prepares that copy for playback the player keeps loading; if that takes longer than
//   the wait above it says the video is taking long, and plays it as soon as it's ready.
//
// Mock data (the browser mock or a `--jobs mock` server) never loads Twitch: its VOD IDs are made
// up, and tests must not load third-party scripts. Neither does sample mode (#347): its analyses
// are real, but the page stays free of third-party players, and the video around each moment
// is in the sample.

import { isYouTubeVideoId } from "@/lib/api/vod";

import { coversWholeVod, type PreviewSource } from "./use-preview-media";

/** Who answers the app's requests: `pending` until known. */
export type Runner =
  | "pending"
  | "browser-mock"
  | "server-mock"
  | "sample"
  | "pipeline"
  | "unreachable";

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

/** How long the player may stay undecided before it says what it has. */
export const PLAYER_PENDING_TIMEOUT_MS = 12_000;

export const MOCK_NOTE =
  "Sample data: a test video stands in for the stream, so the Twitch VOD isn't loaded.";

export const MOCK_NO_VIDEO_NOTE =
  "Sample data: this example has no video to play.";

export const SAMPLE_NOTE =
  "Sample: the video around each top moment plays here. The whole stream is on Twitch.";

export const SAMPLE_NO_VIDEO_NOTE = "Sample: this stream has no video here.";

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
  youtube: "The downloaded copy of this YouTube video can't play here",
  unreachable: "The server didn't answer",
  slow: "The video is taking too long to load",
} as const;

export interface PlayerInputs {
  runner: Runner;
  /** The VOD's Twitch video ID, `null` while it's looked up or when that failed. */
  videoId: string | null;
  /** Whether the video ID is still being looked up. */
  videoIdPending?: boolean;
  /** Whether the job was given a video file on the server (`video_path`). */
  localFile?: boolean;
  /** `navigator.onLine`. */
  online: boolean;
  twitch: TwitchStatus;
  sources: readonly PreviewSource[];
  /** Whether the server has answered about at least one moment's preview. */
  previewsAnswered: boolean;
  durationS: number;
  /** Stop waiting: decide with what is known (after `PLAYER_PENDING_TIMEOUT_MS`). */
  gaveUp?: boolean;
}

/** Why Twitch can't play for a real analysis, or `null` when it can (or may yet). */
function twitchBlocked({
  runner,
  videoId,
  videoIdPending = false,
  online,
  twitch,
  gaveUp = false,
}: PlayerInputs): string | null {
  if (runner === "unreachable") return TWITCH_REASONS.unreachable;
  // A YouTube video (#376) plays from the copy its analysis downloaded, never in Twitch's player.
  if (isYouTubeVideoId(videoId)) return TWITCH_REASONS.youtube;
  if (runner === "pending") return gaveUp ? TWITCH_REASONS.unreachable : null;
  if (!online) return TWITCH_REASONS.offline;
  if (twitch === "failed") return TWITCH_REASONS.failed;
  if (twitch === "timeout") return TWITCH_REASONS.timeout;
  if (videoId === null && !(videoIdPending && !gaveUp)) {
    return TWITCH_REASONS.noVideoId;
  }
  return null;
}

/**
 * Whether the moments' preview files are needed: for mock data, for a job with a local file, and
 * when Twitch can't play. A real analysis playing in Twitch never asks, so the server doesn't
 * start downloading moments nobody watches here.
 */
export function wantsPreviews(inputs: PlayerInputs): boolean {
  const { runner, localFile = false } = inputs;
  if (
    runner === "browser-mock" ||
    runner === "server-mock" ||
    runner === "sample"
  ) {
    return true;
  }
  if (runner === "pending") return false;
  if (runner === "pipeline" && localFile) return true;
  return twitchBlocked(inputs) !== null;
}

export function playerMode(inputs: PlayerInputs): PlayerMode {
  const {
    runner,
    videoId,
    videoIdPending = false,
    localFile = false,
    online,
    twitch,
    sources,
    previewsAnswered,
    durationS,
    gaveUp = false,
  } = inputs;
  const hasMoments = sources.length > 0;
  const waitForPreviews = !previewsAnswered && !gaveUp;

  if (runner === "browser-mock" || runner === "server-mock") {
    if (hasMoments) return { kind: "file", note: MOCK_NOTE };
    if (waitForPreviews) return { kind: "pending" };
    return { kind: "none", note: MOCK_NO_VIDEO_NOTE };
  }
  if (runner === "sample") {
    if (hasMoments) return { kind: "file", note: SAMPLE_NOTE };
    if (waitForPreviews) return { kind: "pending" };
    return { kind: "none", note: SAMPLE_NO_VIDEO_NOTE };
  }
  if (runner === "pending" && !gaveUp) return { kind: "pending" };

  // Twitch already showing: keep it, whatever previews arrive later.
  if (
    runner === "pipeline" &&
    online &&
    videoId &&
    !isYouTubeVideoId(videoId) &&
    (twitch === "loading" || twitch === "ready")
  ) {
    return { kind: "twitch", videoId };
  }

  // A real analysis: a whole-VOD file plays the full stream without Twitch.
  if (sources.some((s) => coversWholeVod(s, durationS))) {
    return { kind: "file", note: null };
  }
  // A job with a local file waits to hear whether the server offers it.
  if (runner === "pipeline" && localFile && waitForPreviews) {
    return { kind: "pending" };
  }

  const reason = twitchBlocked(inputs);
  if (reason === null) {
    if (videoId) return { kind: "twitch", videoId };
    if (videoIdPending && !gaveUp) return { kind: "pending" };
  }
  // A YouTube video's copy the server hasn't offered or refused yet is still being prepared
  // (`use-preview-media.ts` keeps asking): slow, not unplayable.
  const shown =
    reason === null || (reason === TWITCH_REASONS.youtube && !previewsAnswered)
      ? TWITCH_REASONS.slow
      : reason;
  if (hasMoments) return { kind: "file", note: why(shown, true) };
  if (waitForPreviews) return { kind: "pending" };
  return { kind: "none", note: why(shown, false) };
}
