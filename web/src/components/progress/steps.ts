// The five steps the progress view shows for an analysis (#307): Fetch, Chat, Audio, Analyze
// and Render. The contract's six analysis stages (api-contract.md § 3.4) map onto the first
// four; Render is the automatic clip renders that follow a finished analysis (§ 6.1a), so while
// the analysis runs it's the last, upcoming step. `stage` is an open enum: a stage this client
// doesn't know is placed by its position among the server's stages and described in the
// server's own words.

import type {
  AnalysisWarning,
  Job,
  JobOptions,
  JobRenderSummary,
  Progress,
} from "@/lib/api/types";
import { ordinal } from "@/components/ui/progress-pill";
import { TOP_CLIPS } from "@/lib/top-clips";

export type StepKey = "fetch" | "chat" | "audio" | "analyze" | "render";

export type StepStatus = "done" | "current" | "failed" | "upcoming";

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
  { key: "render", label: "Render", about: `Your top ${TOP_CLIPS} clips` },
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

export interface StepPosition {
  /** 0-based index into `STEPS`. */
  index: number;
  /** What's happening in it. */
  activity: string;
}

/** Where a job's progress is among the five steps, or null without progress. */
export function locate(progress: Progress | null): StepPosition | null {
  if (!progress) return null;
  const known = STAGES[progress.stage];
  if (known) {
    return {
      index: STEPS.findIndex((step) => step.key === known.step),
      activity: known.activity,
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

/** "Queued · 2nd in line", as the library's tiles say it, or "Queued" without a place. */
export function queueLine(position: number | null | undefined): string {
  return position && position > 0
    ? `Queued · ${ordinal(position)} in line`
    : "Queued";
}

/**
 * What a screen reader hears when the step changes (never on a percentage tick): "Audio:
 * downloading the stream's audio", or the place in line.
 */
export function announcement(
  job: Pick<Job, "state" | "progress" | "queue_position">,
): string {
  if (job.state === "queued") return queueLine(job.queue_position);
  const at = locate(job.progress);
  if (!at) return "Starting the analysis";
  return `${STEPS[at.index].label}: ${lowerFirst(at.activity)}`;
}

/** What the Render step covers, from what the job asked for (§ 3.1). */
export function renderAbout(options: JobOptions | undefined): string {
  const outputs = options?.outputs;
  if (!outputs || outputs.clips) {
    return outputs?.highlights
      ? `Your top ${TOP_CLIPS} clips and a highlights video`
      : `Your top ${TOP_CLIPS} clips`;
  }
  return outputs.highlights
    ? "Your highlights video"
    : `Your top ${TOP_CLIPS} moments`;
}

/** "3 clips rendering", "1 clip and the highlights video rendering", or null when none are. */
export function rendersLine(
  exports: readonly JobRenderSummary[] | undefined,
  highlights: readonly JobRenderSummary[] | undefined,
): string | null {
  const active = (r: JobRenderSummary) =>
    r.state === "queued" || r.state === "running";
  const clips = (exports ?? []).filter(active).length;
  const video = (highlights ?? []).some(active);
  if (clips === 0 && !video) return null;
  const parts = [
    clips > 0 ? `${clips} ${clips === 1 ? "clip" : "clips"}` : null,
    video ? "the highlights video" : null,
  ].filter(Boolean);
  const what = parts.join(" and ");
  return `${what.charAt(0).toUpperCase()}${what.slice(1)} rendering`;
}

/** A warning a finished step left behind (§ 3.5), in a few words, or null. */
export function stepWarning(
  key: StepKey,
  warnings: readonly AnalysisWarning[],
): string | null {
  const codes = new Set(warnings.map((w) => w.code));
  switch (key) {
    case "fetch":
      if (codes.has("viewer_clips_missing"))
        return "Viewer clips not available";
      if (codes.has("viewer_clips_incomplete"))
        return "Some viewer clips may be missing";
      return null;
    case "chat":
      if (codes.has("chat_missing")) return "No chat replay for this VOD";
      if (codes.has("chat_partly_missing"))
        return "Parts of the chat replay are missing";
      return null;
    case "audio":
      if (codes.has("audio_missing")) return "No audio for this VOD";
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
