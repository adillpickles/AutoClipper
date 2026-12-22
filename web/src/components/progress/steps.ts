// The five steps the progress view shows for an analysis (#307): Fetch, Chat, Audio, Analyze
// and Render. The contract's six analysis stages (api-contract.md § 3.4) map onto the first
// four; Render is the automatic clip renders that follow a finished analysis (§ 6.1a), so while
// the analysis runs it's the last, upcoming step: the view gives way to the results page when
// the analysis is done, and that page's toolbar counts the clips as they finish ("Top 10 · 7
// ready"). `stage` is an open enum: a stage this client doesn't know is placed by its position
// among the server's stages and described in the server's own words.

import type {
  AnalysisWarning,
  Job,
  JobOptions,
  Progress,
} from "@/lib/api/types";
import { ordinal } from "@/components/ui/progress-pill";
import { autoClipCount } from "@/lib/clip-count";
import { JOB_STAGES } from "@/lib/api/stages";
import { isYouTubeVideoId } from "@/lib/api/vod";

export type StepKey = "fetch" | "chat" | "audio" | "analyze" | "render";

export type StepStatus = "done" | "current" | "failed" | "upcoming" | "skipped";

export interface StepInfo {
  key: StepKey;
  label: string;
  /** What the step covers, shown while it isn't the current one. */
  about: string;
}

export const STEPS: readonly StepInfo[] = [
  { key: "fetch", label: "Fetch", about: "VOD details and viewer clips" },
  { key: "chat", label: "Chat", about: "The chat replay" },
  { key: "audio", label: "Audio", about: "The stream's audio" },
  {
    key: "analyze",
    label: "Analyze",
    about: "Chat and audio, every few seconds",
  },
  { key: "render", label: "Render", about: "Your top clips" },
];

/** The steps the analysis itself goes through (all but Render). */
const ANALYSIS_STEPS = 4;

/** Each contract stage: its step and what's happening, in a few plain words. */
const STAGES: Readonly<Record<string, { step: StepKey; activity: string }>> = {
  resolving_vod: { step: "fetch", activity: "Looking up the VOD" },
  fetching_clips: {
    step: "fetch",
    activity: "Collecting the clips viewers made",
  },
  downloading_chat: { step: "chat", activity: "Downloading the chat replay" },
  downloading_audio: {
    step: "audio",
    activity: "Downloading the stream's audio",
  },
  computing_features: {
    step: "analyze",
    activity: "Measuring chat and audio across the stream",
  },
  ranking: { step: "analyze", activity: "Ranking the moments that stand out" },
};

/**
 * A YouTube video's analysis (#376) runs the same stages, but it has no viewer clips (that
 * stage passes straight over), downloads its chat replay when the video has one, and downloads
 * the whole video in the audio stage.
 */
const YOUTUBE_ACTIVITY: Readonly<Record<string, string>> = {
  resolving_vod: "Looking up the video",
  fetching_clips: "Skipping viewer clips (YouTube has none)",
  downloading_chat: "Downloading chat replay",
  downloading_audio: "Downloading the video",
  computing_features: "Measuring the video's audio",
};

/** What each step covers for a YouTube video (`StepList`'s `about`). */
export const YOUTUBE_ABOUT: Readonly<Partial<Record<StepKey, string>>> = {
  fetch: "Video details and Most replayed data",
  chat: "The chat replay, when the video has one",
  audio: "The video and its audio",
  analyze: "Chat, Most replayed data and audio",
};

/** Whether a job analyzes a YouTube video (`yt-<id>`). */
export function isYouTubeJob(job: { video_id?: string | null }): boolean {
  return isYouTubeVideoId(job.video_id);
}

/** The contract stages each step spans, in order. */
const STEP_STAGES: Readonly<Record<StepKey, readonly string[]>> = {
  fetch: ["resolving_vod", "fetching_clips"],
  chat: ["downloading_chat"],
  audio: ["downloading_audio"],
  analyze: ["computing_features", "ranking"],
  render: [],
};

/** The message the contract gives `downloading_audio` (§ 3.4). */
const AUDIO_MESSAGE = JOB_STAGES.find(
  (s) => s.stage === "downloading_audio",
)?.message;

export interface StepPosition {
  /** 0-based index into `STEPS`. */
  index: number;
  /** What's happening in it. */
  activity: string;
}

/** Whether a job analyzes its own video file (`video_path` or upload, § 3.1–3.2). */
export function hasOwnVideo(job: {
  video_path?: string | null;
  video_source?: unknown;
}): boolean {
  if (typeof job.video_path === "string" && job.video_path !== "") return true;
  return job.video_source === "file" || job.video_source === "upload";
}

/**
 * Where a job's progress is among the five steps, or null without progress. `ownVideo`: the
 * job has its own video file, so its audio step converts that file's audio instead of
 * downloading it (§ 3.4).
 */
export function locate(
  progress: Progress | null,
  {
    ownVideo = false,
    youtube = false,
  }: { ownVideo?: boolean; youtube?: boolean } = {},
): StepPosition | null {
  if (!progress) return null;
  const known = STAGES[progress.stage];
  if (known) {
    const activity =
      progress.stage === "downloading_audio"
        ? audioActivity(
            progress.message,
            ownVideo,
            youtube ? YOUTUBE_ACTIVITY.downloading_audio : known.activity,
          )
        : ((youtube ? YOUTUBE_ACTIVITY[progress.stage] : undefined) ??
          known.activity);
    return {
      index: STEPS.findIndex((step) => step.key === known.step),
      activity,
    };
  }
  // A stage this client doesn't know: place it by its share of the server's stages.
  const { stage_index: at, stage_count: count } = progress;
  const index =
    count > 0 && at > 0
      ? Math.ceil((Math.min(at, count) / count) * ANALYSIS_STEPS) - 1
      : 0;
  return {
    index: Math.min(ANALYSIS_STEPS - 1, Math.max(0, index)),
    activity: progress.message.trim() || "Working",
  };
}

/** The status of each of the five steps. */
export function stepStatuses(
  job: Pick<Job, "state" | "progress">,
): StepStatus[] {
  if (job.state === "queued") return STEPS.map(() => "upcoming");
  if (job.state === "done") return STEPS.map(() => "done");
  const at = locate(job.progress);
  // Running without progress yet: it has just started.
  if (!at) {
    return job.state === "running"
      ? STEPS.map((_, i) => (i === 0 ? "current" : "upcoming"))
      : STEPS.map(() => "upcoming");
  }
  const here: StepStatus = job.state === "failed" ? "failed" : "current";
  return STEPS.map((_, i) =>
    i < at.index ? "done" : i === at.index ? here : "upcoming",
  );
}

/**
 * What the audio step is doing: the server's own words when they differ from the contract's
 * "Downloading audio", else converting the job's own video file's audio or downloading the
 * stream's or video's.
 */
function audioActivity(
  message: string,
  ownVideo: boolean,
  downloadLabel: string,
): string {
  const said = message.trim();
  if (said && said !== AUDIO_MESSAGE) return said;
  return ownVideo ? "Converting the video's audio" : downloadLabel;
}

/** The measured share of the current stage, 0–1, or null when the server hasn't one. */
export function stageFraction(progress: Progress | null): number | null {
  const fraction = progress?.stage_fraction;
  if (
    fraction === null ||
    fraction === undefined ||
    !Number.isFinite(fraction)
  ) {
    return null;
  }
  return Math.min(1, Math.max(0, fraction));
}

/**
 * The measured share of the current *step*, 0–1, or null. Fetch and Analyze span two stages
 * each, so a stage's share is placed within its step (the second stage starts at a half): the
 * step's share never resets when its second stage begins. An unknown stage gives its own share.
 */
export function stepFraction(progress: Progress | null): number | null {
  const fraction = stageFraction(progress);
  if (fraction === null || !progress) return null;
  const known = STAGES[progress.stage];
  if (!known) return fraction;
  const stages = STEP_STAGES[known.step];
  const at = Math.max(0, stages.indexOf(progress.stage));
  return (at + fraction) / Math.max(1, stages.length);
}

/** A step's share as a whole percentage: rounded down, and at most 99 while it runs. */
export function stepPercent(fraction: number): number {
  // The epsilon keeps float error from rounding a whole share down (0.29 * 100 is 28.99…).
  return Math.min(99, Math.max(0, Math.floor(fraction * 100 + 1e-9)));
}

/** "Queued · 2nd in line", as the library's tiles say it, or "Queued" without a place. */
export function queueLine(position: number | null | undefined): string {
  return position && position > 0
    ? `Queued · ${ordinal(position)} in line`
    : "Queued";
}

/** What each step is doing, as announced once when it begins. */
const STEP_ANNOUNCEMENTS: Readonly<Record<StepKey, string>> = {
  fetch: "looking up the VOD and its viewer clips",
  chat: "downloading the chat replay",
  audio: "downloading the stream's audio",
  analyze: "finding the moments that stand out",
  render: "rendering your clips",
};

/**
 * What a screen reader hears when the step changes: "Audio: downloading the stream's audio",
 * or the place in line. It depends on the step only, so a step that spans two stages (Fetch,
 * Analyze) is announced once, and a percentage tick never changes it.
 */
export function announcement(
  job: Pick<Job, "state" | "progress" | "queue_position"> & {
    video_path?: string | null;
    video_source?: unknown;
    video_id?: string | null;
  },
): string {
  if (job.state === "queued") return queueLine(job.queue_position);
  const youtube = isYouTubeJob(job);
  const at = locate(job.progress, { ownVideo: hasOwnVideo(job), youtube });
  if (!at) return "Starting the analysis";
  const step = STEPS[at.index];
  // The audio step is one stage, so its own words (downloading or converting) can't change
  // within it.
  const doing =
    job.progress?.stage === "downloading_audio" || youtube
      ? lowerFirst(at.activity)
      : STEP_ANNOUNCEMENTS[step.key];
  return `${step.label}: ${doing}`;
}

/** The job's clip count when known: its chosen count, else the Auto count for its range. */
function renderClipCount(
  options: JobOptions | undefined,
  durationS: number | null | undefined,
): number | null {
  if (typeof options?.clip_count === "number") return options.clip_count;
  if (durationS == null || !Number.isFinite(durationS) || durationS <= 0) {
    return null;
  }
  const start = Math.max(0, options?.range_start_s ?? 0);
  const end = Math.min(options?.range_end_s ?? durationS, durationS);
  return end > start ? autoClipCount(end - start) : autoClipCount(durationS);
}

/** What the Render step covers, from what the job asked for (§ 3.1). */
export function renderAbout(
  options: JobOptions | undefined,
  durationS?: number | null,
): string {
  const outputs = options?.outputs;
  if (!outputs || outputs.clips) {
    const count = renderClipCount(options, durationS);
    const clips = count === null ? "Your top clips" : `Your top ${count} clips`;
    return outputs?.highlights ? `${clips} and a highlights video` : clips;
  }
  return outputs.highlights
    ? "Your highlights video"
    : "No automatic clips or video";
}

/**
 * Why a warning's input is missing (§ 3.5): `download_failed` when a download was tried and
 * failed, `no_replay` when Twitch has no chat replay. An open enum, and absent on older servers
 * and results, so it's read defensively.
 */
export function warningReason(warning: AnalysisWarning): string | null {
  const reason = (warning as { reason?: unknown }).reason;
  return typeof reason === "string" && reason !== "" ? reason : null;
}

/** A warning a finished step left behind (§ 3.5), in a few words, or null. */
export function stepWarning(
  key: StepKey,
  warnings: readonly AnalysisWarning[],
  { youtube = false }: { youtube?: boolean } = {},
): string | null {
  const codes = new Set(warnings.map((w) => w.code));
  const chatMissing = warnings.find((w) => w.code === "chat_missing");
  const audioMissing = warnings.find((w) => w.code === "audio_missing");
  switch (key) {
    case "fetch":
      if (codes.has("most_replayed_missing"))
        return "Most replayed data not available";
      if (codes.has("viewer_clips_missing"))
        return "Viewer clips not available";
      if (codes.has("viewer_clips_incomplete"))
        return "Some viewer clips may be missing";
      return null;
    case "chat":
      // A download that failed isn't a VOD without a replay: trying again later may help.
      if (chatMissing) {
        return warningReason(chatMissing) === "download_failed"
          ? "Chat couldn't be downloaded"
          : "No chat replay for this VOD";
      }
      if (codes.has("chat_partly_missing"))
        return "Parts of the chat replay are missing";
      return null;
    case "audio":
      // Likewise a failed audio download, apart from a VOD or video with no audio.
      if (audioMissing) {
        return warningReason(audioMissing) === "download_failed"
          ? "Audio couldn't be downloaded"
          : youtube
            ? "No audio for this video"
            : "No audio for this VOD";
      }
      if (codes.has("audio_partly_muted"))
        return "Twitch muted parts of the audio";
      if (codes.has("audio_partly_silent"))
        return "Parts of the audio are silent";
      return null;
    default:
      return null;
  }
}

/** "Downloading the chat replay" → "downloading the chat replay". */
export function lowerFirst(text: string): string {
  return text ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
}
