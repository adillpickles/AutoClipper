// Mock mode of the API client: the § 11 scenarios of docs/architecture/api-contract.md, run in
// the browser. A job's state follows from the time since it was created (queued for one step,
// then one step per stage), so polling shows queued, running and the final state, and a page
// reload or a new tab picks up where it was: jobs are kept in localStorage, like the server keeps
// them until it restarts.

import type { ApiClient } from "@/lib/api/client";
import { ApiRequestError } from "@/lib/api/errors";
import chatMissing from "@/lib/api/fixtures/result-chat-missing.json";
import emptyResult from "@/lib/api/fixtures/result-empty.json";
import exampleResult from "@/lib/api/fixtures/result-example.json";
import noClips from "@/lib/api/fixtures/result-no-clips.json";
import type {
  AiHelperSettings,
  AiProvider,
  AnalysisResult,
  AnalysisWarning,
  ApiError,
  Candidate,
  CandidateMedia,
  CaptionOptions,
  CaptionPlacement,
  CaptionStyle,
  ChannelVod,
  ChannelVodsResponse,
  ClipCaptions,
  ClipTimeline,
  ClipTimelineParams,
  CreateExportRequest,
  CreateHighlightsRequest,
  CreateJobRequest,
  DeleteJobResponse,
  Export,
  Filmstrip,
  Framing,
  HighlightsOrder,
  HighlightsSegment,
  HighlightsVideo,
  Job,
  JobChannelsResponse,
  JobListResponse,
  JobOptions,
  JobRenderProgress,
  JobRenderSummary,
  JobSummary,
  ListJobChannelsParams,
  ListJobsParams,
  OpenCaptionStyle,
  Profile,
  ProfileSettings,
  Progress,
  Rect,
  SaveTwitchKeysRequest,
  State,
  StorageCleanupResult,
  StorageUsage,
  UpdateAiHelperRequest,
  UpdateProfilesRequest,
  UploadVideoOptions,
  VideoSource,
  VideoUpload,
  VodInfo,
} from "@/lib/api/types";
import {
  BUILTIN_PROFILE_IDS,
  CAPTION_COLOR_PATTERN,
  CAPTION_PLACEMENTS,
  CAPTION_STYLES,
  CLIP_LENGTHS_S,
  LEGACY_BOTTOM_PLACEMENT,
  MAX_PROFILES,
  MIN_RANGE_S,
  MIN_RECT_SIZE,
} from "@/lib/api/types";
import { INVALID_CHANNEL_MESSAGE, parseChannel } from "@/lib/api/channel";
import {
  channelFilter,
  channelKeyer,
  jobChannels,
  MAX_JOBS_PER_CHANNEL,
  YOUTUBE_CHANNEL_PREFIX,
} from "@/lib/api/job-channels";
import {
  EXPORT_STAGES,
  HIGHLIGHTS_STAGES,
  JOB_STAGES,
  LOCAL_AUDIO_MESSAGE,
} from "@/lib/api/stages";
import {
  hasSupportedVideoExtension,
  INVALID_VOD_MESSAGE,
  looksAbsolute,
  parseVod,
  videoPageUrl,
} from "@/lib/api/vod";
import {
  buildClipFilename,
  buildHighlightsFilename,
  deduplicateFilename,
} from "@/lib/filenames";
import { MIN_TRIM_DURATION_S } from "@/lib/trim";
import { MAX_CLIP_COUNT, MIN_CLIP_COUNT } from "@/lib/clip-count";
import {
  automaticExportRequest,
  automaticHighlightsRequest,
  automaticLook,
} from "@/lib/automatic-outputs";

/** Length of one mock step (queued, then each stage). */
export const MOCK_STEP_MS = 2000;

const STORAGE_KEY = "autoclipper.mock.v1";
const NO_MEDIA_VIDEO_ID = "9000000007";
/** Sample files the results screen (#30) serves from `public/mock-media/`. */
const PREVIEW_URL = "/mock-media/preview.mp4";
const CLIP_URL = "/mock-media/clip.mp4";
const HIGHLIGHTS_URL = "/mock-media/highlights.mp4";

interface Scenario {
  result?: AnalysisResult;
  error?: ApiError;
  failAtStage?: number; // 1-based
  warnings: AnalysisWarning[];
  fractions: boolean; // whether downloading_audio reports a measured fraction
}

const CHAT_MISSING: AnalysisWarning = {
  code: "chat_missing",
  message:
    "Chat replay isn't available for this VOD, so moments are ranked from audio and viewer clips only.",
  // Twitch has no replay; a failed download would be "download_failed" (§ 3.5).
  reason: "no_replay",
};
const AUDIO_MISSING: AnalysisWarning = {
  code: "audio_missing",
  message:
    "Audio isn't available for this VOD, so moments are ranked from chat and viewer clips only.",
};

function scenarioFor(videoId: string): Scenario {
  const result = (fixture: unknown): AnalysisResult =>
    fixture as AnalysisResult;
  switch (videoId) {
    case "9000000002":
      return {
        result: result(noClips),
        warnings: [],
        fractions: true,
      };
    case "9000000003":
      return {
        result: result(chatMissing),
        warnings: [CHAT_MISSING],
        fractions: true,
      };
    case "9000000004":
      return {
        error: {
          code: "vod_unavailable",
          message:
            "This VOD isn't available on Twitch. It may have been deleted, expired or made private.",
          details: null,
        },
        failAtStage: 1,
        warnings: [],
        fractions: false,
      };
    case "9000000005":
      return {
        error: {
          code: "no_usable_signals",
          message:
            "This VOD has no chat replay, no usable audio and no viewer clips, so there's nothing to rank.",
          details: null,
        },
        failAtStage: 4,
        warnings: [CHAT_MISSING, AUDIO_MISSING],
        fractions: false,
      };
    case "9000000006":
      return {
        result: result(emptyResult),
        warnings: [],
        fractions: true,
      };
    default: {
      const base = result(exampleResult);
      const video = MOCK_YOUTUBE_VIDEOS.find(
        (entry) => entry.video_id === videoId,
      );
      return {
        result: {
          ...base,
          vod: {
            ...base.vod,
            video_id: videoId,
            ...(video && {
              title: video.title,
              created_at: video.created_at,
              broadcaster_id: MOCK_YOUTUBE_CHANNEL_ID,
              broadcaster_display_name: "Mock Videos",
            }),
          },
        },
        warnings: [],
        fractions: true,
      };
    }
  }
}

interface StoredJob {
  job_id: string;
  video_id: string;
  video_path: string | null;
  upload_id?: string | null;
  created_ms: number;
  seq?: number;
  /** Fixed FIFO start time preserved across deletions of finished jobs (§ 9.3). */
  start_ms?: number;
  /** The options it was created with (#259); missing on jobs saved before them. */
  options?: JobOptions;
  /** Its automatic outputs were queued when it finished (§ 6.1a, #268). */
  auto_queued?: boolean;
}

/**
 * A render queued automatically when its job finished (§ 6.1a, #268): it renders after user
 * work and may be dropped while it waits, until a user request matching it, at
 * `promoted_ms`, moves it up to user priority, after the user's renders queued before it
 * (`promoted_seq`, from the same counter as `seq`).
 */
interface AutomaticRender {
  auto?: boolean;
  promoted_ms?: number;
  promoted_seq?: number;
}

interface StoredUpload {
  upload_id: string;
  filename: string;
  size_bytes: number;
  duration_s: number | null;
}

type StoredExportInner = Omit<
  Export,
  | "state"
  | "progress"
  | "error"
  | "download_url"
  | "filename"
  | "started_at"
  | "updated_at"
  | "finished_at"
>;

interface StoredExport extends AutomaticRender {
  export: StoredExportInner;
  created_ms: number;
  /** Creation order; exports made in the same millisecond still render first in, first out. */
  seq?: number;
  /** Fixed FIFO start time preserved across deletions of finished jobs (§ 9.3). */
  start_ms?: number;
}

type StoredHighlightsInner = Omit<
  HighlightsVideo,
  | "state"
  | "progress"
  | "error"
  | "download_url"
  | "filename"
  | "duration_s"
  | "started_at"
  | "updated_at"
  | "finished_at"
>;

interface StoredHighlights extends AutomaticRender {
  highlights: StoredHighlightsInner;
  created_ms: number;
  /** Creation order within highlights videos; renders interleave with exports by time (§ 9.3). */
  seq?: number;
  /** Fixed FIFO start time preserved across deletions of finished jobs (§ 9.3). */
  start_ms?: number;
}

interface Store {
  jobs: Record<string, StoredJob>;
  uploads: Record<string, StoredUpload>;
  exports: Record<string, StoredExport>;
  highlights: Record<string, StoredHighlights>;
  /** One enqueue counter across both render kinds, so equal timestamps stay first in, first out. */
  next_seq: number;
  /** Saved profiles (§ 9.10); null until the first `PUT /profiles`. */
  profiles: ProfileSettings | null;
}

let memory: Store = {
  jobs: {},
  uploads: {},
  exports: {},
  highlights: {},
  next_seq: 0,
  profiles: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function storedRecord<T>(
  value: unknown,
  strings: readonly string[],
  numbers: readonly string[],
  nested?: string,
): Record<string, T> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => {
      if (!isRecord(entry)) return false;
      if (!strings.every((key) => typeof entry[key] === "string")) return false;
      if (!numbers.every((key) => isFiniteNumber(entry[key]))) return false;
      return nested === undefined || isRecord(entry[nested]);
    }),
  ) as Record<string, T>;
}

function load(): Store {
  try {
    const text = window.localStorage.getItem(STORAGE_KEY);
    if (text) {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const profiles = parsed.profiles;
        memory = {
          jobs: storedRecord<StoredJob>(
            parsed.jobs,
            ["job_id", "video_id"],
            ["created_ms"],
          ),
          uploads: storedRecord<StoredUpload>(
            parsed.uploads,
            ["upload_id", "filename"],
            ["size_bytes"],
          ),
          exports: storedRecord<StoredExport>(
            parsed.exports,
            [],
            ["created_ms"],
            "export",
          ),
          highlights: storedRecord<StoredHighlights>(
            parsed.highlights,
            [],
            ["created_ms"],
            "highlights",
          ),
          next_seq: isFiniteNumber(parsed.next_seq) ? parsed.next_seq : 0,
          profiles:
            isRecord(profiles) &&
            Array.isArray(profiles.profiles) &&
            typeof profiles.default_profile_id === "string"
              ? (profiles as unknown as ProfileSettings)
              : null,
        };
      }
    }
  } catch {
    // No localStorage (blocked, server render): keep the in-memory copy.
  }
  return memory;
}

function save(store: Store): void {
  memory = store;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // See load().
  }
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function notFound(code: string, message: string): ApiRequestError {
  return new ApiRequestError(404, { code, message, details: null });
}

const JOB_NOT_FOUND = () =>
  notFound(
    "job_not_found",
    "This analysis no longer exists. The server may have restarted; analyze the VOD again.",
  );

/**
 * Steps each analysis stage takes in the mock. The audio download is the one stage with a
 * measured fraction, so it lasts several polls and the progress bar visibly moves.
 */
const STAGE_STEPS: readonly number[] = [1, 1, 1, 4, 1, 1];
const TOTAL_STEPS = STAGE_STEPS.reduce((a, b) => a + b, 0);

function runSteps(job: StoredJob): number {
  const lastStage = jobScenario(job).failAtStage ?? JOB_STAGES.length;
  return STAGE_STEPS.slice(0, lastStage).reduce((a, b) => a + b, 0);
}

/** The worker's range check (§ 3.5): a range with under a minute of the VOD fails the job. */
const RANGE_PAST_END: ApiError = {
  code: "invalid_range",
  message:
    "The range starts too close to the end of this VOD. Pick a range with at least a minute of the VOD in it.",
  details: null,
};

/** A job's scenario: its VOD's, unless its range leaves under a minute of the VOD (#259). */
function jobScenario(job: StoredJob): Scenario {
  const start = job.options?.range_start_s ?? null;
  const duration = mockVodInfo(job.video_id)?.duration_s;
  if (
    start !== null &&
    duration !== undefined &&
    duration - start < MIN_RANGE_S
  ) {
    return {
      error: RANGE_PAST_END,
      failAtStage: 1,
      warnings: [],
      fractions: false,
    };
  }
  return scenarioFor(job.video_id);
}

/**
 * When each job starts running: one analysis at a time, first in first out, and never before it
 * has been queued for one step. The real server runs a few at once (`AUTOCLIPPER_ANALYSIS_WORKERS`,
 * 2 by default, § 9.3), with jobs for one VOD one after another; one at a time is the simplest
 * schedule the contract allows, and enough for frontend work.
 */
export function schedule(
  jobs: Record<string, StoredJob>,
  stepMs = MOCK_STEP_MS,
): Map<string, number> {
  const starts = new Map<string, number>();
  let free = -Infinity;
  const ordered = Object.values(jobs).sort(
    (a, b) =>
      a.created_ms - b.created_ms ||
      (a.seq ?? 0) - (b.seq ?? 0) ||
      a.job_id.localeCompare(b.job_id),
  );
  for (const job of ordered) {
    const start = job.start_ms ?? Math.max(job.created_ms + stepMs, free);
    starts.set(job.job_id, start);
    free = Math.max(free, start + runSteps(job) * stepMs);
  }
  return starts;
}

/**
 * The job as the mock server would report it `now` (milliseconds since the epoch), given when
 * it starts running (`startMs`, from `schedule`; by default as if it were alone).
 */
export function jobAt(
  stored: StoredJob,
  now: number,
  startMs = stored.created_ms + MOCK_STEP_MS,
  stepMs = MOCK_STEP_MS,
  queuePosition: number | null = 1,
): Job {
  const scenario = jobScenario(stored);
  const lastStage = scenario.failAtStage ?? JOB_STAGES.length;
  const base = {
    job_id: stored.job_id,
    video_id: stored.video_id,
    video_path: stored.video_path,
    video_source: videoSource(stored),
    created_at: iso(stored.created_ms),
    options: { ...DEFAULT_JOB_OPTIONS, ...(stored.options ?? {}) },
    queue_position: null,
  };
  // The estimate assumes the whole job runs, as a real server's would (#259).
  const estimate = (at: number) =>
    estimateAt(at - startMs, TOTAL_STEPS * stepMs);
  if (now < startMs) {
    return {
      ...base,
      state: "queued",
      progress: null,
      warnings: [],
      error: null,
      started_at: null,
      updated_at: base.created_at,
      finished_at: null,
      queue_position: queuePosition,
    };
  }
  const startedAt = iso(startMs);
  // A job with its own video file converts its audio rather than downloading it, unmeasured
  // like the server's (§ 3.4, #302).
  const localAudio = hasVideoFile(stored);
  const jobProgress = (
    index: number,
    fraction: number | null,
    at: number,
  ): Progress => {
    const reported = progress(JOB_STAGES, index, fraction, estimate(at));
    return localAudio && reported.stage === "downloading_audio"
      ? { ...reported, message: LOCAL_AUDIO_MESSAGE }
      : reported;
  };
  let stageStart = startMs;
  for (let index = 1; index <= lastStage; index++) {
    const length = STAGE_STEPS[index - 1] * stepMs;
    if (now < stageStart + length) {
      const fraction =
        scenario.fractions &&
        !localAudio &&
        JOB_STAGES[index - 1].stage === "downloading_audio"
          ? Math.min(1, (now - stageStart) / length)
          : null;
      return {
        ...base,
        state: "running",
        progress: jobProgress(index, fraction, now),
        warnings: [],
        error: null,
        started_at: startedAt,
        updated_at: iso(now),
        finished_at: null,
      };
    }
    stageStart += length;
  }
  const finishedAt = iso(stageStart);
  if (scenario.error) {
    return {
      ...base,
      state: "failed",
      progress: jobProgress(lastStage, null, stageStart),
      warnings: scenario.warnings,
      error: scenario.error,
      started_at: startedAt,
      updated_at: finishedAt,
      finished_at: finishedAt,
    };
  }
  return {
    ...base,
    state: "done",
    progress: null,
    warnings: scenario.warnings,
    error: null,
    started_at: startedAt,
    updated_at: finishedAt,
    finished_at: finishedAt,
  };
}

function jobNow(store: Store, jobId: string, now: number): Job | null {
  const stored = store.jobs[jobId];
  if (!stored) return null;
  const starts = schedule(store.jobs);
  const positions = queuePositions(store.jobs, starts, now);
  const job = jobAt(
    stored,
    now,
    starts.get(jobId),
    MOCK_STEP_MS,
    positions.get(jobId) ?? null,
  );
  return { ...job, automatic_renders: automaticRendersAt(store, job, now) };
}

/**
 * How far a done job's automatic renders have got at `at` (§ 3.4, #302); null until done. The
 * mock queues them as it reads the store, so they're never still being queued.
 */
function automaticRendersAt(
  store: Store,
  job: Job,
  at: number,
  renderStarts?: Map<string, number>,
): JobRenderProgress | null {
  if (job.state !== "done") return null;
  const starts =
    renderStarts ?? renderSchedule(store.exports, store.highlights);
  const states: State[] = [
    ...Object.values(store.exports)
      .filter((entry) => entry.auto && entry.export.job_id === job.job_id)
      .map((entry) =>
        exportStateAt(entry, at, starts.get(entry.export.export_id)),
      ),
    ...Object.values(store.highlights)
      .filter((entry) => entry.auto && entry.highlights.job_id === job.job_id)
      .map((entry) =>
        highlightsStateAt(
          entry,
          at,
          starts.get(entry.highlights.highlights_id),
        ),
      ),
  ];
  return {
    total: states.length,
    done: states.filter((state) => state === "done").length,
    failed: states.filter((state) => state === "failed").length,
    queuing: false,
  };
}

/**
 * The 1-based place of each queued job in the analysis queue at `now` (#259): jobs that
 * haven't started yet, in the order they will start.
 */
export function queuePositions(
  jobs: Record<string, StoredJob>,
  starts: Map<string, number>,
  now: number,
): Map<string, number> {
  const startOf = (job: StoredJob) =>
    starts.get(job.job_id) ?? job.created_ms + MOCK_STEP_MS;
  const queued = Object.values(jobs)
    .filter((job) => now < startOf(job))
    .sort(
      (a, b) =>
        startOf(a) - startOf(b) ||
        (a.seq ?? 0) - (b.seq ?? 0) ||
        a.job_id.localeCompare(b.job_id),
    );
  return new Map(queued.map((job, index) => [job.job_id, index + 1]));
}

/** An overall estimate after `elapsedMs` of work expected to take `totalMs` (#259). */
function estimateAt(
  elapsedMs: number,
  totalMs: number,
): Pick<Progress, "overall_fraction" | "eta_s"> {
  const elapsed = Math.min(Math.max(0, elapsedMs), totalMs);
  return {
    overall_fraction: Math.round((elapsed / totalMs) * 1000) / 1000,
    // Whole seconds, like the server's (§ 3.4).
    eta_s: Math.round((totalMs - elapsed) / 1000),
  };
}

function progress(
  stages: ReadonlyArray<{ stage: string; message: string }>,
  index: number,
  fraction: number | null,
  estimate: Pick<Progress, "overall_fraction" | "eta_s"> = {
    overall_fraction: null,
    eta_s: null,
  },
): Progress {
  const { stage, message } = stages[index - 1];
  return {
    stage,
    stage_index: index,
    stage_count: stages.length,
    stage_fraction: fraction,
    message,
    ...estimate,
  };
}

function doneJob(
  jobId: string,
  now: number,
): { stored: StoredJob; result: AnalysisResult } {
  const store = load();
  const stored = store.jobs[jobId];
  const job = jobNow(store, jobId, now);
  if (!stored || !job) throw JOB_NOT_FOUND();
  if (job.state !== "done") {
    throw new ApiRequestError(409, {
      code: "job_not_done",
      message: "This analysis hasn't finished yet.",
      details: { state: job.state },
    });
  }
  const result = structuredClone(
    scenarioFor(stored.video_id).result as AnalysisResult,
  );
  return {
    stored,
    result: { ...result, generated_at: job.finished_at ?? result.generated_at },
  };
}

function mediaFor(
  stored: StoredJob,
  result: AnalysisResult,
  candidateId: string,
): CandidateMedia {
  const candidate = result.candidates.find(
    (c) => c.candidate_id === candidateId,
  );
  if (!candidate)
    throw notFound(
      "candidate_not_found",
      "This moment isn't part of the analysis.",
    );
  const duration = result.vod.duration_s;
  const hasLocalSource =
    stored.video_path !== null || (stored.upload_id ?? null) !== null;
  if (stored.video_id === NO_MEDIA_VIDEO_ID && !hasLocalSource) {
    return {
      job_id: stored.job_id,
      candidate_id: candidateId,
      video_id: stored.video_id,
      preview: {
        status: "unavailable",
        kind: null,
        url: null,
        media_start_s: null,
        media_end_s: null,
        reason: "source_unavailable",
        message:
          "Preview isn't available: Twitch doesn't offer this VOD's video for download. It may have been deleted or be subscriber-only.",
      },
      export: {
        status: "unavailable",
        reason: "source_unavailable",
        message:
          "Export isn't available: Twitch doesn't offer this VOD's video for download. If you have the video file, analyze the VOD again with it.",
        min_start_s: null,
        max_end_s: null,
        max_duration_s: null,
        layouts: [],
      },
    };
  }
  return {
    job_id: stored.job_id,
    candidate_id: candidateId,
    video_id: stored.video_id,
    preview: {
      status: "available",
      kind: "video_file",
      url: PREVIEW_URL,
      media_start_s: 0,
      media_end_s: duration,
      reason: null,
      message: null,
    },
    export: {
      status: "available",
      reason: null,
      message: null,
      min_start_s: 0,
      max_end_s: duration,
      max_duration_s: 90,
      // Like `autoclipper serve --jobs mock` without AUTOCLIPPER_EXPORT_REGION: `stacked` is
      // always offered because the facecam is detected per clip (contract § 5, § 6.1), and
      // the mock offers fit and screenshare so the editor can be built (#259).
      layouts: ["center_crop", "stacked", "fit", "screenshare"],
    },
  };
}

/**
 * What a finished `stacked` export reports in the mock: the sample video has no facecam, so,
 * like the real server on such a scene, it's framed on the gameplay and says so (#218, #313:
 * `layout_note_kind` `no_facecam`, one `gameplay` part).
 */
export const MOCK_STACKED_FALLBACK_NOTE =
  "No facecam found in this clip, so it's framed on the middle of the picture.";

/**
 * What a finished `screenshare` export reports in the mock: without a facecam in the sample
 * video it falls back to `fit`, the whole frame, as the real server does (#260).
 */
export const MOCK_SCREENSHARE_FALLBACK_NOTE =
  "No facecam found in this part of the stream, so this clip shows the whole frame.";

/** Length of one render step: renders are quick in the mock so the cards fill in visibly. */
export const MOCK_RENDER_STEP_MS = 800;

function renderStages(captions: boolean) {
  return EXPORT_STAGES.map((s, i) => ({ ...s, index: i + 1 })).filter(
    (s) => s.stage !== "transcribing" || captions,
  );
}

function highlightsStages(captions: boolean) {
  return HIGHLIGHTS_STAGES.map((s, i) => ({ ...s, index: i + 1 })).filter(
    (s) => s.stage !== "transcribing" || captions,
  );
}

/** One queued render of either kind: what the mock's render schedule (§ 9.3) needs to plan. */
interface RenderSlot extends AutomaticRender {
  id: string;
  created_ms: number;
  seq: number;
  steps: number;
  start_ms?: number;
}

function renderSlots(
  exports: Record<string, StoredExport>,
  highlights: Record<string, StoredHighlights>,
): RenderSlot[] {
  return [
    ...Object.values(exports).map((item) => ({
      id: item.export.export_id,
      created_ms: item.created_ms,
      seq: item.seq ?? 0,
      steps: renderStages(item.export.captions).length,
      start_ms: item.start_ms,
      auto: item.auto,
      promoted_ms: item.promoted_ms,
      promoted_seq: item.promoted_seq,
    })),
    ...Object.values(highlights).map((item) => ({
      id: item.highlights.highlights_id,
      created_ms: item.created_ms,
      seq: item.seq ?? 0,
      steps: highlightsStages(item.highlights.captions).length,
      start_ms: item.start_ms,
      auto: item.auto,
      promoted_ms: item.promoted_ms,
      promoted_seq: item.promoted_seq,
    })),
  ];
}

/**
 * When each render starts: one render at a time, each after being queued for at least one
 * step. Whenever the worker is free it takes what a user asked for first, then the automatic
 * renders of finished jobs (§ 6.1a, § 9.3), each first in, first out across exports and
 * highlights videos; a promoted automatic render counts as asked for right after `promoted_ms`.
 * The real server may run a few at once (`AUTOCLIPPER_RENDER_WORKERS`, § 9.3); one at a time is the
 * simplest schedule the contract allows, and enough for frontend work.
 */
export function renderSchedule(
  exports: Record<string, StoredExport>,
  highlights: Record<string, StoredHighlights> = {},
  stepMs = MOCK_RENDER_STEP_MS,
): Map<string, number> {
  const starts = new Map<string, number>();
  let free = -Infinity;
  const slots = renderSlots(exports, highlights).sort(
    (a, b) =>
      a.created_ms - b.created_ms || a.seq - b.seq || a.id.localeCompare(b.id),
  );
  // Starts kept when a job was deleted (`start_ms`) belong to renders older than every other.
  const open: RenderSlot[] = [];
  for (const slot of slots) {
    if (slot.start_ms === undefined) {
      open.push(slot);
      continue;
    }
    starts.set(slot.id, slot.start_ms);
    free = Math.max(free, slot.start_ms + slot.steps * stepMs);
  }
  const ready = (slot: RenderSlot) => slot.created_ms + stepMs;
  // A user's render, or a promoted one, before an automatic one; then by when it was queued
  // at that priority (a promoted one when it was promoted).
  const rank = (slot: RenderSlot, t: number): [number, number, number] => {
    if (!slot.auto) return [0, slot.created_ms, slot.seq];
    // Promoted by a request at `promoted_ms`: picks from then on, never one made that moment.
    if (slot.promoted_ms !== undefined && slot.promoted_ms < t) {
      return [0, slot.promoted_ms, slot.promoted_seq ?? slot.seq];
    }
    return [1, slot.created_ms, slot.seq];
  };
  const before = (a: number[], b: number[]) =>
    a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const pending: RenderSlot[] = [];
  let next = 0;
  while (next < open.length || pending.length > 0) {
    const earliest = Math.min(
      ...pending.map(ready),
      next < open.length ? ready(open[next]) : Infinity,
    );
    const t = Math.max(free, earliest);
    while (next < open.length && ready(open[next]) <= t)
      pending.push(open[next++]);
    let best = 0;
    for (let i = 1; i < pending.length; i++) {
      if (before(rank(pending[i], t), rank(pending[best], t)) < 0) best = i;
    }
    const [slot] = pending.splice(best, 1);
    starts.set(slot.id, t);
    free = t + slot.steps * stepMs;
  }
  return starts;
}

/** The export as the mock server would report it at `now`, given when it starts rendering. */
export function exportAt(
  stored: StoredExport,
  now: number,
  startMs = stored.created_ms + MOCK_RENDER_STEP_MS,
  stepMs = MOCK_RENDER_STEP_MS,
  filename?: string,
): Export {
  const stages = renderStages(stored.export.captions);
  const base = stored.export;
  if (now < startMs) {
    return {
      ...base,
      state: "queued",
      progress: null,
      error: null,
      download_url: null,
      filename: null,
      started_at: null,
      updated_at: base.created_at,
      finished_at: null,
    };
  }
  const step = Math.floor((now - startMs) / stepMs);
  if (step < stages.length) {
    const current = stages[step];
    return {
      ...base,
      state: "running",
      progress: {
        stage: current.stage,
        stage_index: current.index,
        stage_count: EXPORT_STAGES.length,
        stage_fraction: null,
        message: current.message,
        ...estimateAt(now - startMs, stages.length * stepMs),
      },
      error: null,
      download_url: null,
      filename: null,
      started_at: iso(startMs),
      updated_at: iso(now),
      finished_at: null,
    };
  }
  const finishedAt = iso(startMs + stages.length * stepMs);
  const resolvedFilename =
    filename ?? mockClipFilename(base, scenarioFor(base.video_id).result);
  // The sample video has no facecam, so a facecam layout falls back, unless the request
  // sent the facecam's region itself: the real server renders a `facecam_crop` as asked.
  const fallback: [string, string] | null =
    (base.facecam_crop ?? null) !== null
      ? null
      : base.layout === "stacked"
        ? ["center_crop", MOCK_STACKED_FALLBACK_NOTE]
        : base.layout === "screenshare"
          ? ["fit", MOCK_SCREENSHARE_FALLBACK_NOTE]
          : null;
  // A `stacked` render without a facecam crop is framed part by part (#313): here one part,
  // on the gameplay. The sample stands in for every mock VOD, so nothing is remembered.
  const framed =
    base.layout === "stacked" && (base.facecam_crop ?? null) === null;
  return {
    ...base,
    state: "done",
    progress: null,
    error: null,
    download_url: CLIP_URL,
    filename: resolvedFilename,
    effective_layout: fallback?.[0] ?? null,
    layout_note: fallback?.[1] ?? null,
    layout_note_kind: fallback ? "no_facecam" : null,
    parts: framed
      ? [{ start_s: base.start_s, end_s: base.end_s, kind: "gameplay" }]
      : null,
    facecam_remembered: null,
    started_at: iso(startMs),
    updated_at: finishedAt,
    finished_at: finishedAt,
  };
}

function mockClipFilename(
  item: StoredExportInner,
  result: AnalysisResult | undefined,
): string {
  const candidate = result?.candidates.find(
    (entry) => entry.candidate_id === item.candidate_id,
  );
  return buildClipFilename({
    channel: result?.vod.broadcaster_display_name,
    createdAt: result?.vod.created_at,
    title: candidate?.title,
    rank: candidate?.rank,
    startS: item.start_s,
    fallbackId: item.video_id,
  });
}

function mockHighlightsFilename(
  videoId: string,
  result: AnalysisResult | undefined,
): string {
  return buildHighlightsFilename({
    channel: result?.vod.broadcaster_display_name,
    createdAt: result?.vod.created_at,
    fallbackId: videoId,
  });
}

function mockRenderFilename(
  store: Store,
  jobId: string,
  kind: "export" | "highlights",
  renderId: string,
  schedule: ReadonlyMap<string, number>,
): string | undefined {
  const storedJob = store.jobs[jobId];
  const scenarioResult = storedJob
    ? scenarioFor(storedJob.video_id).result
    : undefined;
  const used = new Set<string>();
  // The shared FIFO worker has already completed every slot before this one.
  for (const id of schedule.keys()) {
    const clip = kind === "export" ? store.exports[id]?.export : undefined;
    const reel =
      kind === "highlights" ? store.highlights[id]?.highlights : undefined;
    let base: string;
    if (clip?.job_id === jobId) base = mockClipFilename(clip, scenarioResult);
    else if (reel?.job_id === jobId) {
      base = mockHighlightsFilename(reel.video_id, scenarioResult);
    } else {
      continue;
    }
    const unique = deduplicateFilename(base, used);
    if (id === renderId) return unique;
  }
  return undefined;
}

function exportStateAt(
  stored: StoredExport,
  now: number,
  startMs = stored.created_ms + MOCK_RENDER_STEP_MS,
  stepMs = MOCK_RENDER_STEP_MS,
): Export["state"] {
  if (now < startMs) return "queued";
  const stages = renderStages(stored.export.captions);
  const step = Math.floor((now - startMs) / stepMs);
  return step < stages.length ? "running" : "done";
}

function highlightsStateAt(
  stored: StoredHighlights,
  now: number,
  startMs = stored.created_ms + MOCK_RENDER_STEP_MS,
  stepMs = MOCK_RENDER_STEP_MS,
): HighlightsVideo["state"] {
  if (now < startMs) return "queued";
  const stages = highlightsStages(stored.highlights.captions);
  const step = Math.floor((now - startMs) / stepMs);
  return step < stages.length ? "running" : "done";
}

function exportNow(store: Store, exportId: string, now: number): Export | null {
  const stored = store.exports[exportId];
  if (!stored) return null;
  const schedule = renderSchedule(store.exports, store.highlights);
  const startMs = schedule.get(exportId);
  const state = exportStateAt(stored, now, startMs);
  const filename =
    state === "done"
      ? mockRenderFilename(
          store,
          stored.export.job_id,
          "export",
          exportId,
          schedule,
        )
      : undefined;
  return exportAt(stored, now, startMs, MOCK_RENDER_STEP_MS, filename);
}

/** The highlights video as the mock server would report it at `now` (§ 7.2). */
export function highlightsAt(
  stored: StoredHighlights,
  now: number,
  startMs = stored.created_ms + MOCK_RENDER_STEP_MS,
  stepMs = MOCK_RENDER_STEP_MS,
  filename?: string,
): HighlightsVideo {
  const stages = highlightsStages(stored.highlights.captions);
  const base = stored.highlights;
  if (now < startMs) {
    return {
      ...base,
      state: "queued",
      progress: null,
      error: null,
      download_url: null,
      filename: null,
      duration_s: null,
      started_at: null,
      updated_at: base.created_at,
      finished_at: null,
    };
  }
  const step = Math.floor((now - startMs) / stepMs);
  if (step < stages.length) {
    const current = stages[step];
    return {
      ...base,
      state: "running",
      progress: {
        stage: current.stage,
        stage_index: current.index,
        stage_count: HIGHLIGHTS_STAGES.length,
        stage_fraction: null,
        message: current.message,
        ...estimateAt(now - startMs, stages.length * stepMs),
      },
      error: null,
      download_url: null,
      filename: null,
      duration_s: null,
      started_at: iso(startMs),
      updated_at: iso(now),
      finished_at: null,
    };
  }
  const finishedAt = iso(startMs + stages.length * stepMs);
  const resolvedFilename =
    filename ??
    mockHighlightsFilename(base.video_id, scenarioFor(base.video_id).result);
  return {
    ...base,
    state: "done",
    progress: null,
    error: null,
    download_url: HIGHLIGHTS_URL,
    filename: resolvedFilename,
    duration_s: base.segments.reduce(
      (sum, segment) => sum + (segment.end_s - segment.start_s),
      0,
    ),
    started_at: iso(startMs),
    updated_at: finishedAt,
    finished_at: finishedAt,
  };
}

function highlightsNow(
  store: Store,
  highlightsId: string,
  now: number,
): HighlightsVideo | null {
  const stored = store.highlights[highlightsId];
  if (!stored) return null;
  const schedule = renderSchedule(store.exports, store.highlights);
  const startMs = schedule.get(highlightsId);
  const state = highlightsStateAt(stored, now, startMs);
  const filename =
    state === "done"
      ? mockRenderFilename(
          store,
          stored.highlights.job_id,
          "highlights",
          highlightsId,
          schedule,
        )
      : undefined;
  return highlightsAt(stored, now, startMs, MOCK_RENDER_STEP_MS, filename);
}

const MOCK_PREANALYZED_VIDEO_IDS = new Set(["9000000002"]);

/**
 * The `long_titles` mock channel lists the usual VODs under titles as long as real ones, to
 * check that nothing on the Channels page runs past the window.
 */
export const MOCK_LONG_TITLE_CHANNEL = "long_titles";

export function mockLongTitle(title: string): string {
  return `[687/730] HAPPY THANKSGIVING REACTING TO EVERYTHING WITH CHAT ALL NIGHT LONG UNTIL THE SUN COMES UP AGAIN !drops !merch !discord ${title}`;
}

const MOCK_CHANNEL_VODS: ReadonlyArray<{
  video_id: string;
  view_count: number;
}> = [
  { video_id: "9000000003", view_count: 2890 },
  { video_id: "9000000001", view_count: 4820 },
  { video_id: "9000000002", view_count: 3410 },
  { video_id: "9000000006", view_count: 640 },
  { video_id: "9000000007", view_count: 1210 },
];

const MOCK_YOUTUBE_CHANNEL_ID = "UCMockVideos000000000000";
const MOCK_YOUTUBE_EMPTY_ID = "UCMockEmpty0000000000000";

/** The mock YouTube channel's list, newest first (§ 11). */
const MOCK_YOUTUBE_VIDEOS: ReadonlyArray<
  Pick<
    ChannelVod,
    "video_id" | "title" | "created_at" | "view_count" | "was_live"
  > & { created_at: string }
> = [
  {
    video_id: "yt-MockStream2",
    title: "Synthetic live stream 2",
    created_at: "2026-10-13T00:00:00Z",
    view_count: 5310,
    was_live: true,
  },
  {
    video_id: "yt-MockVideo02",
    title: "Synthetic video 2",
    created_at: "2026-10-12T00:00:00Z",
    view_count: 8120,
    was_live: false,
  },
  {
    video_id: "yt-MockStream1",
    title: "Synthetic live stream 1",
    created_at: "2026-10-06T00:00:00Z",
    view_count: 4470,
    was_live: true,
  },
  {
    video_id: "yt-MockVideo01",
    title: "Synthetic video 1",
    created_at: "2026-09-22T00:00:00Z",
    view_count: 9050,
    was_live: false,
  },
];

/** The § 11 listing of a YouTube channel (a `parseChannel` value that isn't a Twitch login). */
function mockYouTubeListing(
  channel: string,
  limit: number,
  finished: ReadonlyMap<string, string>,
  active: ReadonlyMap<string, string>,
): ChannelVodsResponse {
  if (channel === "@unknown_channel") {
    throw new ApiRequestError(404, {
      code: "channel_not_found",
      message:
        "No YouTube channel with that handle was found. Check the spelling, or leave out the @ for a Twitch channel.",
      details: null,
    });
  }
  if (channel === "@youtube_error") {
    throw new ApiRequestError(502, {
      code: "upstream_unavailable",
      message:
        "YouTube couldn't be reached. Check the connection and try again.",
      details: null,
    });
  }
  if (
    channel === "@empty_channel" ||
    channel === `${YOUTUBE_CHANNEL_PREFIX}${MOCK_YOUTUBE_EMPTY_ID}`
  ) {
    return {
      channel: {
        platform: "youtube",
        broadcaster_id: MOCK_YOUTUBE_EMPTY_ID,
        login: "empty_channel",
        display_name: "Empty Channel",
        profile_image_url: null,
      },
      vods: [],
      truncated: false,
    };
  }
  const login = MOCK_LOGINS[MOCK_YOUTUBE_CHANNEL_ID];
  return {
    channel: {
      platform: "youtube",
      broadcaster_id: MOCK_YOUTUBE_CHANNEL_ID,
      login,
      display_name: "Mock Videos",
      profile_image_url: mockAvatarUrl(login),
    },
    vods: MOCK_YOUTUBE_VIDEOS.slice(0, limit).map((video) => ({
      ...video,
      created_at_estimated: true,
      duration_s: (scenarioFor(video.video_id).result as AnalysisResult).vod
        .duration_s,
      thumbnail_url: mockThumbnailUrl(video.video_id, video.title),
      url: videoPageUrl(video.video_id),
      analyzed: finished.has(video.video_id),
      last_job_id: finished.get(video.video_id) ?? null,
      active_job_id: active.get(video.video_id) ?? null,
    })),
    truncated: MOCK_YOUTUBE_VIDEOS.length > limit,
  };
}

type JobSource = Pick<
  StoredJob,
  "video_id" | "video_path" | "upload_id" | "options"
>;

/**
 * What makes two analyses the same: the VOD, the video source it reads (§ 3.1), and the range
 * and clip length it analyzes (#259). Output options don't change the analysis.
 */
function jobSourceKey(job: JobSource): string {
  const options = job.options ?? DEFAULT_JOB_OPTIONS;
  return JSON.stringify([
    job.video_id,
    job.video_path,
    job.upload_id ?? null,
    options.range_start_s,
    options.range_end_s,
    options.clip_length,
  ]);
}

/** Library order (§ 3.7): negative when `a` is newer than `b`. */
function compareJobsNewestFirst(
  a: Pick<StoredJob, "created_ms" | "seq" | "job_id">,
  b: Pick<StoredJob, "created_ms" | "seq" | "job_id">,
): number {
  return (
    b.created_ms - a.created_ms ||
    (b.seq ?? 0) - (a.seq ?? 0) ||
    b.job_id.localeCompare(a.job_id)
  );
}

/**
 * One Library row per analysis key (§ 3.7): prefer the running job, then the newest job that
 * hasn't failed, then the newest job.
 */
function libraryRows(
  jobs: StoredJob[],
  at: number,
  starts: Map<string, number>,
): StoredJob[] {
  const best = new Map<string, { stored: StoredJob; priority: number }>();
  for (const stored of jobs) {
    const key = jobSourceKey(stored);
    const state = jobAt(stored, at, starts.get(stored.job_id)).state;
    const priority = state === "running" ? 2 : state === "failed" ? 0 : 1;
    const current = best.get(key);
    if (
      !current ||
      priority > current.priority ||
      (priority === current.priority &&
        compareJobsNewestFirst(stored, current.stored) < 0)
    ) {
      best.set(key, { stored, priority });
    }
  }
  return [...best.values()].map((entry) => entry.stored);
}

/** Find a job for the same input, skipping completed jobs on a re-analysis (§ 3.1, § 3.9). */
function findReusableJob(
  store: Store,
  source: JobSource,
  at: number,
  activeOnly: boolean,
): { stored: StoredJob; state: State } | null {
  const key = jobSourceKey(source);
  const starts = schedule(store.jobs);
  let reusable: { stored: StoredJob; state: State } | null = null;
  for (const stored of Object.values(store.jobs)) {
    if (jobSourceKey(stored) !== key) continue;
    const state = jobAt(stored, at, starts.get(stored.job_id)).state;
    if (state === "failed" || (activeOnly && state === "done")) continue;
    if (reusable) {
      // Older stores can contain both a queued and running copy of the same analysis.
      if (activeOnly && state !== reusable.state) {
        if (state !== "running") continue;
      } else if (compareJobsNewestFirst(stored, reusable.stored) >= 0) {
        continue;
      }
    }
    reusable = { stored, state };
  }
  return reusable;
}

/** Add a new job for `source` to the store (§ 3.1). */
function insertJob(store: Store, source: JobSource, at: number): Job {
  const seq = (store.next_seq ?? 0) + 1;
  const stored: StoredJob = {
    job_id: randomId("job"),
    video_id: source.video_id,
    video_path: source.video_path,
    upload_id: source.upload_id ?? null,
    created_ms: at,
    seq,
    options: source.options ?? DEFAULT_JOB_OPTIONS,
  };
  const next = {
    ...store,
    next_seq: seq,
    jobs: { ...store.jobs, [stored.job_id]: stored },
  };
  save(next);
  return jobNow(next, stored.job_id, at) as Job;
}

/** At most this many automatic renders wait at a time (§ 6.1a); the oldest are dropped. */
export const MAX_QUEUED_AUTO_RENDERS = 63;

/** A new export record, as `createExport` stores it. */
function storedExport(
  request: CreateExportRequest,
  videoId: string,
  at: number,
  seq: number,
  crop: Rect | null = null,
  facecamCrop: Rect | null = null,
): StoredExport {
  // Normalized; left out when it changes nothing, so older stored records read the same.
  const { caption_options: asked, ...rest } = request;
  const captionOptions = captionOptionsFrom(asked, "caption_options");
  return {
    export: {
      export_id: randomId("exp"),
      video_id: videoId,
      created_at: iso(at),
      ...rest,
      crop,
      facecam_crop: facecamCrop,
      caption_style: request.caption_style ?? null,
      ...(captionOptions ? { caption_options: captionOptions } : {}),
    },
    created_ms: at,
    seq,
  };
}

/** A new highlights record of resolved, ordered `segments`, as `createHighlights` stores it. */
function storedHighlights(
  jobId: string,
  videoId: string,
  segments: HighlightsSegment[],
  order: HighlightsOrder,
  captions: boolean,
  captionStyle: CaptionStyle | null,
  at: number,
  seq: number,
  captionOptions: CaptionOptions | null = null,
): StoredHighlights {
  return {
    highlights: {
      highlights_id: randomId("hl"),
      job_id: jobId,
      video_id: videoId,
      segments,
      order,
      captions,
      caption_style: captionStyle,
      ...(captionOptions ? { caption_options: captionOptions } : {}),
      created_at: iso(at),
    },
    created_ms: at,
    seq,
  };
}

/**
 * Queue a finished job's automatic outputs at `at` (§ 6.1a): its top `top` clips when `clips`,
 * then its highlights video when `highlights`, with the job's layout, captions and caption
 * style, exactly the requests the results page sends. A render the job already has for the
 * same request is kept instead. The mock's layouts and caption styles never change, so a job's
 * always render as asked. Then the oldest waiting automatic renders beyond
 * `MAX_QUEUED_AUTO_RENDERS` are dropped, like the server's.
 */
function queueAutomaticOutputs(
  store: Store,
  stored: StoredJob,
  at: number,
  top: number,
  { clips, highlights }: { clips: boolean; highlights: boolean },
  maxWaiting = MAX_QUEUED_AUTO_RENDERS,
): Store {
  const result = scenarioFor(stored.video_id).result;
  if (!result) return store;
  const options = stored.options ?? DEFAULT_JOB_OPTIONS;
  const look = automaticLook(options, true, CAPTION_STYLES);
  const limit = options.clip_count ?? top;
  const candidates = result.candidates.slice(0, limit);
  const availability = (candidate: Candidate) =>
    mediaFor(stored, result, candidate.candidate_id).export;
  let seq = store.next_seq ?? 0;
  const exports = { ...store.exports };
  const reels = { ...store.highlights };
  const starts = renderSchedule(store.exports, store.highlights);
  // The look carries the job's caption options with its captions (§ 6.1a, #302, #313), so
  // these are exactly the requests the results page and the highlights dialog send.
  if (clips) {
    for (const candidate of candidates) {
      const base = automaticExportRequest(
        stored.job_id,
        candidate,
        availability(candidate),
        options,
        look,
      );
      if (base === null) continue;
      const request = base;
      const existing = Object.values(store.exports).some(
        (entry) =>
          sameExportRequest(entry, request) &&
          exportStateAt(entry, at, starts.get(entry.export.export_id)) !==
            "failed",
      );
      if (existing) continue;
      const created: StoredExport = {
        ...storedExport(request, stored.video_id, at, ++seq),
        auto: true,
      };
      exports[created.export.export_id] = created;
    }
  }
  const reel = highlights
    ? automaticHighlightsRequest(stored.job_id, candidates, availability, look)
    : null;
  if (reel !== null) {
    const segments = reel.segments ?? [];
    const existing = Object.values(store.highlights).some(
      (entry) =>
        sameHighlights(entry, reel, segments) &&
        highlightsStateAt(
          entry,
          at,
          starts.get(entry.highlights.highlights_id),
        ) !== "failed",
    );
    if (!existing) {
      const created: StoredHighlights = {
        ...storedHighlights(
          stored.job_id,
          stored.video_id,
          segments,
          "chronological",
          reel.captions ?? false,
          reel.caption_style ?? null,
          at,
          ++seq,
          captionOptionsFrom(reel.caption_options, "caption_options"),
        ),
        auto: true,
      };
      reels[created.highlights.highlights_id] = created;
    }
  }
  return dropOldAutomaticRenders(
    { ...store, next_seq: seq, exports, highlights: reels },
    at,
    maxWaiting,
  );
}

/**
 * The store with `entry` promoted at `at` when it's an automatic render still waiting: a user
 * asked for it, so it renders before the other automatic ones from now on (§ 6.1a). `place`
 * puts the changed record back. Saved when it changed.
 */
function promoted<T extends AutomaticRender>(
  store: Store,
  entry: T,
  state: State,
  at: number,
  place: (entry: T) => Partial<Store>,
): Store {
  if (!entry.auto || entry.promoted_ms !== undefined || state !== "queued") {
    return store;
  }
  const seq = (store.next_seq ?? 0) + 1;
  const next = {
    ...store,
    next_seq: seq,
    ...place({ ...entry, promoted_ms: at, promoted_seq: seq }),
  };
  save(next);
  return next;
}

/**
 * Keep at most `maxWaiting` automatic renders waiting at `at`, oldest out. Every mock render
 * is queued for a step first, so one that starts within that step counts as taken, as a free
 * server worker takes it at once.
 */
function dropOldAutomaticRenders(
  store: Store,
  at: number,
  maxWaiting: number,
): Store {
  const starts = renderSchedule(store.exports, store.highlights);
  const waiting = (entry: AutomaticRender, id: string) =>
    entry.auto === true &&
    !(entry.promoted_ms !== undefined && entry.promoted_ms <= at) &&
    at + MOCK_RENDER_STEP_MS < (starts.get(id) ?? Infinity);
  const queued = [
    ...Object.values(store.exports)
      .filter((entry) => waiting(entry, entry.export.export_id))
      .map((entry) => ({
        entry: entry as StoredExport | StoredHighlights,
        id: entry.export.export_id,
        kind: "export" as const,
      })),
    ...Object.values(store.highlights)
      .filter((entry) => waiting(entry, entry.highlights.highlights_id))
      .map((entry) => ({
        entry: entry as StoredExport | StoredHighlights,
        id: entry.highlights.highlights_id,
        kind: "highlights" as const,
      })),
  ].sort(
    (a, b) =>
      a.entry.created_ms - b.entry.created_ms ||
      (a.entry.seq ?? 0) - (b.entry.seq ?? 0),
  );
  const excess = queued.length - Math.max(maxWaiting, 0);
  if (excess <= 0) return store;
  const exports = { ...store.exports };
  const highlights = { ...store.highlights };
  for (const { id, kind } of queued.slice(0, excess)) {
    if (kind === "export") delete exports[id];
    else delete highlights[id];
  }
  return { ...store, exports, highlights };
}

/**
 * The store once every job that has finished by `at` has queued its automatic outputs
 * (§ 6.1a), as the server queues them the moment a job finishes: each job's outputs are queued
 * at its own finish time, in the order the jobs finished, so the render schedule is the one the
 * server would have followed. Saved when anything changed.
 */
function settleAutomaticOutputs(
  store: Store,
  at: number,
  top: number,
  maxWaiting = MAX_QUEUED_AUTO_RENDERS,
): Store {
  if (top <= 0) return store;
  const starts = schedule(store.jobs);
  const finished: Array<{ stored: StoredJob; job: Job; finishedMs: number }> =
    [];
  for (const stored of Object.values(store.jobs)) {
    if (stored.auto_queued) continue;
    const job = jobAt(stored, at, starts.get(stored.job_id));
    if (job.state !== "done" && job.state !== "failed") continue;
    finished.push({
      stored,
      job,
      finishedMs: Date.parse(job.finished_at ?? job.updated_at),
    });
  }
  if (finished.length === 0) return store;
  finished.sort(
    (a, b) =>
      a.finishedMs - b.finishedMs || (a.stored.seq ?? 0) - (b.stored.seq ?? 0),
  );
  let next = store;
  for (const { stored, job, finishedMs } of finished) {
    if (job.state === "done") {
      const outputs = (stored.options ?? DEFAULT_JOB_OPTIONS).outputs;
      next = queueAutomaticOutputs(
        next,
        stored,
        finishedMs,
        top,
        outputs,
        maxWaiting,
      );
    }
    next = {
      ...next,
      jobs: { ...next.jobs, [stored.job_id]: { ...stored, auto_queued: true } },
    };
  }
  save(next);
  return next;
}

/** Whether `entry` renders exactly `request`, which has no crops (§ 6.1 reuse). */
function sameExportRequest(
  entry: StoredExport,
  request: CreateExportRequest,
): boolean {
  const base = entry.export;
  return (
    base.job_id === request.job_id &&
    base.candidate_id === request.candidate_id &&
    base.start_s === request.start_s &&
    base.end_s === request.end_s &&
    base.layout === request.layout &&
    base.captions === request.captions &&
    (base.crop ?? null) === null &&
    (base.facecam_crop ?? null) === null &&
    (!request.captions ||
      (captionLook(base.caption_style) === captionLook(request.caption_style) &&
        sameCaptionOptions(base.caption_options, request.caption_options)))
  );
}

/** Whether `entry` is the highlights video of `request` with resolved `segments` (§ 7.1). */
function sameHighlights(
  entry: StoredHighlights,
  request: CreateHighlightsRequest,
  segments: HighlightsSegment[],
): boolean {
  const base = entry.highlights;
  const captions = request.captions ?? false;
  return (
    base.job_id === request.job_id &&
    base.order === (request.order ?? "chronological") &&
    base.captions === captions &&
    (!captions ||
      (captionLook(base.caption_style) === captionLook(request.caption_style) &&
        sameCaptionOptions(base.caption_options, request.caption_options))) &&
    base.segments.length === segments.length &&
    base.segments.every(
      (segment, i) =>
        segment.candidate_id === segments[i].candidate_id &&
        segment.start_s === segments[i].start_s &&
        segment.end_s === segments[i].end_s,
    )
  );
}

/** The newest queued or running job of each VOD (#259), for channel tiles. */
function activeJobsByVideo(store: Store, at: number): Map<string, string> {
  const starts = schedule(store.jobs);
  const newest = new Map<string, StoredJob>();
  for (const stored of Object.values(store.jobs)) {
    const state = jobAt(stored, at, starts.get(stored.job_id)).state;
    if (state !== "queued" && state !== "running") continue;
    const prev = newest.get(stored.video_id);
    if (!prev || compareJobsNewestFirst(stored, prev) < 0) {
      newest.set(stored.video_id, stored);
    }
  }
  return new Map([...newest].map(([videoId, job]) => [videoId, job.job_id]));
}

function doneJobsByVideo(store: Store, at: number): Map<string, string> {
  const map = new Map<string, string>();
  for (const [videoId, entry] of doneJobsWithTimes(store, at)) {
    map.set(videoId, entry.jobId);
  }
  return map;
}

/** Each VOD's most recently finished job and when it finished. */
function doneJobsWithTimes(
  store: Store,
  at: number,
): Map<string, { finishedAt: string; jobId: string }> {
  const latest = new Map<string, { finishedAt: string; jobId: string }>();
  const starts = schedule(store.jobs);
  for (const stored of Object.values(store.jobs)) {
    const job = jobAt(stored, at, starts.get(stored.job_id));
    if (job.state !== "done") continue;
    const finishedAt = job.finished_at ?? job.updated_at;
    const prev = latest.get(job.video_id);
    if (!prev || finishedAt >= prev.finishedAt) {
      latest.set(job.video_id, { finishedAt, jobId: job.job_id });
    }
  }
  return latest;
}

/** Length of one simulated upload step in browser mock mode. */
export const MOCK_UPLOAD_STEP_MS = 100;

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Upload cancelled.", "AbortError"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Upload cancelled.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The in-browser mock client. `autoExportTop` is how many top clips a finished job exports by
 * itself (§ 6.1a, the server's `auto_export_top`), with its highlights video when it asked for
 * one; the app's client passes `TOP_CLIPS`, and tests leave it 0 unless they test it, as the
 * backend's tests do. `maxQueuedAutoRenders` is the server's `max_queued_auto_exports`.
 */
export function createMockClient(
  now: () => number = Date.now,
  uploadStepMs = MOCK_UPLOAD_STEP_MS,
  {
    autoExportTop = 0,
    maxQueuedAutoRenders = MAX_QUEUED_AUTO_RENDERS,
  }: { autoExportTop?: number; maxQueuedAutoRenders?: number } = {},
): ApiClient {
  // Every call sees the store with each job that has finished by now having queued its
  // automatic outputs, as the server queues them the moment a job finishes.
  const current = (): Store =>
    settleAutomaticOutputs(load(), now(), autoExportTop, maxQueuedAutoRenders);
  // The AI helper's settings (#385), in memory only: the mock never calls a provider, and it
  // keeps only whether a key was given, never the key.
  let aiHelper: AiHelperSettings = {
    enabled: false,
    provider: "deepseek",
    key_saved: false,
    providers: [...MOCK_AI_PROVIDERS],
  };
  const client = {
    async getHealth() {
      return {
        status: "ok" as const,
        schema_version: "1.2",
        job_runner: "mock" as const,
        captions_available: true,
        caption_styles: [...CAPTION_STYLES],
        layouts: [...LAYOUTS],
        // Like the mock server: on, so the caption options screens can be built against it.
        caption_options: true,
      };
    },

    async getPreflight() {
      return {
        status: "ok" as const,
        checks: [],
      };
    },

    async getToolSetup() {
      return {
        state: "idle" as const,
        items: [],
        error: null,
        started_at: null,
        updated_at: iso(now()),
        finished_at: null,
      };
    },

    async getSettings() {
      return { output_folder: null, last_copy: null };
    },

    async updateSettings() {
      // The in-browser mock has no files to copy.
      throw new ApiRequestError(409, {
        code: "settings_backend_required",
        message: "Connect to the local backend to choose an output folder.",
        details: null,
      });
    },

    async getStorage(): Promise<StorageUsage> {
      // The in-browser mock has no disk to measure; Settings shows its backend note instead.
      return {
        groups: [
          { id: "source_media", bytes: 0, deletable: true },
          { id: "uploads", bytes: 0, deletable: true },
          { id: "renders", bytes: 0, deletable: true },
          { id: "working", bytes: 0, deletable: true },
          { id: "kept", bytes: 0, deletable: false },
          { id: "output_folder", bytes: 0, deletable: false },
        ],
        vods: [],
        free_bytes: null,
        busy: false,
      };
    },

    async cleanupStorage(): Promise<StorageCleanupResult> {
      throw new ApiRequestError(409, {
        code: "settings_backend_required",
        message: "Connect to the local backend to see and free up disk space.",
        details: null,
      });
    },

    async saveTwitchKeys(request: SaveTwitchKeysRequest) {
      // A pretend check: "bad" in either key plays Twitch saying no.
      const keys = `${request.client_id} ${request.client_secret}`;
      if (keys.toLowerCase().includes("bad")) {
        throw new ApiRequestError(422, {
          code: "twitch_keys_rejected",
          message:
            "Twitch didn't accept these keys. Check the Client ID and Secret, then try again.",
          details: { reason: "rejected" },
        });
      }
      return { status: "ok" as const, checks: [] };
    },

    async getAiHelper() {
      return structuredClone(aiHelper);
    },

    async updateAiHelper(request: UpdateAiHelperRequest) {
      // Like the server (§ 9.11): left out keeps the key, blank removes it.
      const keySaved =
        request.api_key == null
          ? aiHelper.key_saved
          : request.api_key.trim() !== "";
      if (request.enabled && !keySaved) {
        throw new ApiRequestError(422, {
          code: "ai_helper_key_missing",
          message: "Add an API key to turn the AI helper on.",
          details: null,
        });
      }
      aiHelper = {
        ...aiHelper,
        enabled: request.enabled,
        provider: request.provider,
        key_saved: keySaved,
      };
      return structuredClone(aiHelper);
    },

    async checkAiKey() {
      return {
        ok: false,
        message: "Connect to the local backend to check a key.",
      };
    },

    async startToolSetup() {
      const ts = iso(now());
      return {
        setup: {
          state: "done" as const,
          items: [],
          error: null,
          started_at: ts,
          updated_at: ts,
          finished_at: ts,
        },
        started: false,
      };
    },

    async getChannelVods(
      channel: string,
      limit = 20,
    ): Promise<ChannelVodsResponse> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message:
            "The request is invalid: query.limit must be between 1 and 100.",
          details: { fields: ["query.limit"] },
        });
      }
      const login = parseChannel(channel);
      if (login === null) {
        const message =
          parseVod(channel) !== null
            ? "That's a VOD link or ID, not a channel. Paste a channel link like twitch.tv/<name> or youtube.com/@<name>."
            : INVALID_CHANNEL_MESSAGE;
        throw new ApiRequestError(422, {
          code: "invalid_channel",
          message,
          details: null,
        });
      }
      if (/[@/:]/.test(login)) {
        return mockYouTubeListing(
          login,
          limit,
          doneJobsByVideo(current(), now()),
          activeJobsByVideo(current(), now()),
        );
      }
      if (login === "unknown_channel") {
        throw new ApiRequestError(404, {
          code: "channel_not_found",
          message:
            "No Twitch channel with that name was found. Check the spelling and try again.",
          details: null,
        });
      }
      if (login === "no_credentials") {
        throw new ApiRequestError(503, {
          code: "twitch_credentials_missing",
          message:
            "Twitch API credentials aren't configured on this server. Add your Twitch keys in Settings, or set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in .env, to browse channel VODs.",
          details: { missing: ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"] },
        });
      }
      if (login === "twitch_error") {
        throw new ApiRequestError(502, {
          code: "upstream_unavailable",
          message: "Twitch isn't responding right now. Try again in a moment.",
          details: null,
        });
      }
      if (login === "empty_channel") {
        return {
          channel: {
            platform: "twitch",
            broadcaster_id: "9100000099",
            login: "empty_channel",
            display_name: "Empty_Channel",
            profile_image_url: null,
          },
          vods: [],
          truncated: false,
        };
      }
      const finished = doneJobsByVideo(current(), now());
      const active = activeJobsByVideo(current(), now());
      const vods: ChannelVod[] = MOCK_CHANNEL_VODS.slice(0, limit).map(
        (entry) => {
          const vod = (scenarioFor(entry.video_id).result as AnalysisResult)
            .vod;
          const lastJobId = finished.get(entry.video_id) ?? null;
          return {
            video_id: entry.video_id,
            title:
              login === MOCK_LONG_TITLE_CHANNEL
                ? mockLongTitle(vod.title)
                : vod.title,
            created_at: vod.created_at,
            created_at_estimated: false,
            was_live: true,
            duration_s: vod.duration_s,
            thumbnail_url: mockThumbnailUrl(entry.video_id, vod.title),
            url: `https://www.twitch.tv/videos/${entry.video_id}`,
            view_count: entry.view_count,
            analyzed:
              lastJobId !== null ||
              MOCK_PREANALYZED_VIDEO_IDS.has(entry.video_id),
            last_job_id: lastJobId,
            active_job_id: active.get(entry.video_id) ?? null,
          };
        },
      );
      return {
        channel: {
          platform: "twitch",
          broadcaster_id: "9100000001",
          login,
          // The login, as the mock results name the broadcaster (and the Python mock does).
          display_name: login,
          profile_image_url: mockAvatarUrl(login),
        },
        vods,
        truncated: MOCK_CHANNEL_VODS.length > limit,
      };
    },

    async listJobs(
      params?: ListJobsParams,
      jobIds?: string[],
    ): Promise<JobListResponse> {
      const limit = params?.limit ?? 20;
      const offset = params?.offset ?? 0;
      const stateFilter = params?.state;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message:
            "The request is invalid: query.limit must be between 1 and 100.",
          details: { fields: ["query.limit"] },
        });
      }
      if (!Number.isInteger(offset) || offset < 0) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message: "The request is invalid: query.offset must be at least 0.",
          details: { fields: ["query.offset"] },
        });
      }
      if (
        stateFilter !== undefined &&
        !(["queued", "running", "done", "failed"] as readonly State[]).includes(
          stateFilter,
        )
      ) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message: "The request is invalid: query.state has an invalid value.",
          details: { fields: ["query.state"] },
        });
      }

      const before = params?.before;
      let boundary:
        Pick<StoredJob, "created_ms" | "seq" | "job_id"> | undefined;
      if (before !== undefined) {
        const [timestamp, sequence, jobId, extra] = before.split("|");
        const createdMs = Date.parse(timestamp);
        const seq = Number(sequence);
        if (
          offset !== 0 ||
          !Number.isFinite(createdMs) ||
          !/^-?[0-9]+$/.test(sequence ?? "") ||
          !Number.isSafeInteger(seq) ||
          !/^[A-Za-z0-9_-]{1,64}$/.test(jobId ?? "") ||
          extra !== undefined
        ) {
          throw new ApiRequestError(422, {
            code: "invalid_request",
            message: "Use a valid job cursor without a nonzero offset.",
            details: { fields: ["query.before"] },
          });
        }
        boundary = { created_ms: createdMs, seq, job_id: jobId };
      }

      const store = current();
      const at = now();
      const jobStarts = schedule(store.jobs);
      const positions = queuePositions(store.jobs, jobStarts, at);
      const needle = params?.q?.trim().toLowerCase() ?? "";
      const channel = params?.channel?.trim() ?? "";
      if (channel.length > 128) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message:
            "The request is invalid: query.channel must be at most 128 characters.",
          details: { fields: ["query.channel"] },
        });
      }

      const matched: Array<{
        stored: StoredJob;
        job: Job;
        result: AnalysisResult | null;
      }> = [];
      const rows = libraryRows(Object.values(store.jobs), at, jobStarts);
      const rowIds = jobIds
        ? new Map(rows.map((row) => [jobSourceKey(row), row.job_id]))
        : null;
      const jobs = jobIds
        ? [...new Set(jobIds)]
            .filter((id) => Object.hasOwn(store.jobs, id))
            .map((id) => store.jobs[id])
        : rows;
      const channelFields = (stored: StoredJob) => {
        const vod = mockVodInfo(stored.video_id);
        return {
          video_id: stored.video_id,
          broadcaster_id: vod?.broadcaster_id ?? null,
          broadcaster_login: vod?.broadcaster_login ?? null,
        };
      };
      // Every row of the channel the value names, as the server's filter (§ 3.7).
      const inChannel = channel
        ? channelFilter(
            [...rows].sort(compareJobsNewestFirst).map(channelFields),
            channel,
          )
        : null;
      for (const stored of jobs) {
        const job = jobAt(
          stored,
          at,
          jobStarts.get(stored.job_id),
          MOCK_STEP_MS,
          positions.get(stored.job_id) ?? null,
        );
        if (stateFilter !== undefined && job.state !== stateFilter) continue;
        if (inChannel && !inChannel(channelFields(stored))) continue;
        const result =
          job.state === "done"
            ? (scenarioFor(stored.video_id).result ?? null)
            : null;
        if (needle) {
          const vod = mockVodInfo(stored.video_id);
          const haystack = [
            vod?.title ?? "",
            vod?.broadcaster_display_name ?? "",
            stored.video_id,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(needle)) continue;
        }
        matched.push({ stored, job, result });
      }

      type JobSortKey = Pick<StoredJob, "created_ms" | "seq" | "job_id">;
      const compareJobs = (a: JobSortKey, b: JobSortKey) =>
        b.created_ms - a.created_ms ||
        (b.seq ?? 0) - (a.seq ?? 0) ||
        b.job_id.localeCompare(a.job_id);

      const total = matched.length;
      const eligible = boundary
        ? matched.filter(({ stored }) => compareJobs(stored, boundary) > 0)
        : matched;
      if (!jobIds) eligible.sort((a, b) => compareJobs(a.stored, b.stored));
      const page = jobIds ? eligible : eligible.slice(offset, offset + limit);
      const pageIds = new Set(page.map((entry) => entry.stored.job_id));
      const hasAnyRender =
        Object.values(store.exports).some((e) =>
          pageIds.has(e.export.job_id),
        ) ||
        Object.values(store.highlights).some((h) =>
          pageIds.has(h.highlights.job_id),
        );
      const renderStarts = hasAnyRender
        ? renderSchedule(store.exports, store.highlights)
        : new Map<string, number>();

      const items: JobSummary[] = page.map(({ stored, job, result }) => {
        // Like the mock server, the VOD is known from the start (#259); Twitch has no
        // 9000000004, so that one stays unknown.
        const vod = mockVodInfo(stored.video_id);
        const jobExports = Object.values(store.exports)
          .filter((entry) => entry.export.job_id === stored.job_id)
          .sort(
            (a, b) =>
              b.created_ms - a.created_ms ||
              (b.seq ?? 0) - (a.seq ?? 0) ||
              b.export.export_id.localeCompare(a.export.export_id),
          )
          .map((entry): JobRenderSummary => {
            const evaluated = exportAt(
              entry,
              at,
              renderStarts.get(entry.export.export_id),
            );
            const available = evaluated.state === "done";
            return {
              render_id: evaluated.export_id,
              kind: "export",
              candidate_id: evaluated.candidate_id,
              state: evaluated.state,
              file_available: available,
              download_url: available ? evaluated.download_url : null,
              duration_s: evaluated.end_s - evaluated.start_s,
              created_at: evaluated.created_at,
              finished_at: evaluated.finished_at,
              automatic: entry.auto === true,
            };
          });

        const jobHighlights = Object.values(store.highlights)
          .filter((entry) => entry.highlights.job_id === stored.job_id)
          .sort(
            (a, b) =>
              b.created_ms - a.created_ms ||
              (b.seq ?? 0) - (a.seq ?? 0) ||
              b.highlights.highlights_id.localeCompare(
                a.highlights.highlights_id,
              ),
          )
          .map((entry): JobRenderSummary => {
            const evaluated = highlightsAt(
              entry,
              at,
              renderStarts.get(entry.highlights.highlights_id),
            );
            const available = evaluated.state === "done";
            return {
              render_id: evaluated.highlights_id,
              kind: "highlights",
              candidate_id: null,
              state: evaluated.state,
              file_available: available,
              download_url: available ? evaluated.download_url : null,
              duration_s: evaluated.duration_s,
              created_at: evaluated.created_at,
              finished_at: evaluated.finished_at,
              automatic: entry.auto === true,
            };
          });

        const rowId = rowIds?.get(jobSourceKey(stored));
        return {
          job_id: job.job_id,
          library_row_job_id: rowId && rowId !== job.job_id ? rowId : null,
          video_id: job.video_id,
          video_path: job.video_path,
          state: job.state,
          progress: job.progress,
          title: vod?.title ?? null,
          broadcaster_id: vod?.broadcaster_id ?? null,
          broadcaster_display_name: vod?.broadcaster_display_name ?? null,
          duration_s: vod?.duration_s ?? null,
          thumbnail_url: vod?.thumbnail_url ?? null,
          candidate_count: result ? result.candidates.length : null,
          result_available: job.state === "done",
          export_count: jobExports.filter((e) => e.file_available).length,
          missing_export_count: 0,
          highlights_count: jobHighlights.filter((h) => h.file_available)
            .length,
          missing_highlights_count: 0,
          exports: jobExports,
          highlights: jobHighlights,
          warning_count: job.warnings.length,
          error: job.error,
          created_at: job.created_at,
          started_at: job.started_at,
          updated_at: job.updated_at,
          finished_at: job.finished_at,
          options: job.options ?? DEFAULT_JOB_OPTIONS,
          queue_position: job.queue_position ?? null,
          broadcaster_login: vod?.broadcaster_login ?? null,
          profile_image_url: vod?.profile_image_url ?? null,
          automatic_renders: automaticRendersAt(store, job, at, renderStarts),
          video_source: videoSource(stored),
        };
      });

      const hasMore = !jobIds && offset + items.length < eligible.length;
      const tail = page.at(-1)?.stored;
      return {
        items,
        total,
        limit,
        offset,
        has_more: hasMore,
        next_cursor:
          hasMore && tail
            ? `${new Date(tail.created_ms).toISOString()}|${tail.seq ?? 0}|${tail.job_id}`
            : null,
      };
    },

    async getJobCounts() {
      const { jobs } = current();
      const at = now();
      const starts = schedule(jobs);
      const counts = { running: 0, queued: 0 };
      for (const stored of Object.values(jobs)) {
        const { state } = jobAt(stored, at, starts.get(stored.job_id));
        if (state === "running" || state === "queued") counts[state]++;
      }
      return counts;
    },

    async listJobChannels(
      params?: ListJobChannelsParams,
    ): Promise<JobChannelsResponse> {
      const perChannel = params?.jobs_per_channel ?? 0;
      if (
        !Number.isInteger(perChannel) ||
        perChannel < 0 ||
        perChannel > MAX_JOBS_PER_CHANNEL
      ) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message: `The request is invalid: query.jobs_per_channel must be between 0 and ${MAX_JOBS_PER_CHANNEL}.`,
          details: { fields: ["query.jobs_per_channel"] },
        });
      }
      async function allRows(filters?: ListJobsParams): Promise<JobSummary[]> {
        const rows: JobSummary[] = [];
        let before: string | undefined;
        do {
          const page = await client.listJobs({
            ...filters,
            limit: 100,
            before,
          });
          rows.push(...page.items);
          before = page.next_cursor ?? undefined;
        } while (before);
        return rows;
      }
      const rows = await allRows({ q: params?.q, state: params?.state });
      // Channels are keyed from the whole Library, before the filters, as on the server.
      return jobChannels(rows, perChannel, channelKeyer(await allRows()));
    },

    async getJobStatuses(jobIds: string[]): Promise<JobSummary[]> {
      return (await client.listJobs(undefined, jobIds)).items;
    },

    async uploadVideo(
      file: File,
      options?: UploadVideoOptions,
    ): Promise<VideoUpload> {
      if (options?.signal?.aborted) {
        throw new DOMException("Upload cancelled.", "AbortError");
      }
      if (!hasSupportedVideoExtension(file.name)) {
        throw new ApiRequestError(422, {
          code: "invalid_video_upload",
          message:
            "Unsupported video file type. Use a video file such as .mp4, .mkv, .ts, .mov, .webm, .flv, or .avi.",
          details: null,
        });
      }
      if (file.size <= 0) {
        throw new ApiRequestError(422, {
          code: "invalid_video_upload",
          message: "The uploaded video file is empty.",
          details: null,
        });
      }
      const fractions = [0, 0.25, 0.5, 0.75, 1];
      for (const [index, fraction] of fractions.entries()) {
        if (options?.signal?.aborted) {
          throw new DOMException("Upload cancelled.", "AbortError");
        }
        options?.onProgress?.({
          loaded: Math.round(file.size * fraction),
          total: file.size,
          fraction,
        });
        if (index < fractions.length - 1) {
          await waitWithAbort(uploadStepMs, options?.signal);
        }
      }
      const upload: StoredUpload = {
        upload_id: randomId("upl"),
        filename: file.name,
        size_bytes: file.size,
        duration_s: 360,
      };
      const store = current();
      save({
        ...store,
        uploads: { ...store.uploads, [upload.upload_id]: upload },
      });
      return upload;
    },

    async createJob(request: CreateJobRequest) {
      const videoId = parseVod(request.vod);
      if (videoId === null) {
        throw new ApiRequestError(422, {
          code: "invalid_vod_link",
          message: INVALID_VOD_MESSAGE,
          details: null,
        });
      }
      // The server's order (§ 3.1): the link, then the options, then the video source.
      const options = jobOptionsFrom(request);
      const videoPath = request.video_path?.trim()
        ? request.video_path.trim()
        : null;
      const uploadId = request.upload_id?.trim()
        ? request.upload_id.trim()
        : null;
      if (videoPath !== null && uploadId !== null) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message:
            "The request is invalid: pass either video_path or upload_id, not both.",
          details: { fields: ["video_path", "upload_id"] },
        });
      }
      if (videoPath !== null && !looksAbsolute(videoPath)) {
        throw new ApiRequestError(422, {
          code: "invalid_video_path",
          message:
            "That video file can't be opened. Check the path and that it's a complete video file.",
          details: null,
        });
      }
      const store = current();
      if (uploadId !== null && !store.uploads[uploadId]) {
        throw new ApiRequestError(422, {
          code: "invalid_video_upload",
          message:
            "The uploaded video file is missing or can't be opened. Upload the video again.",
          details: null,
        });
      }
      const at = now();
      const source: JobSource = {
        video_id: videoId,
        video_path: videoPath,
        upload_id: uploadId,
        options,
      };
      const reusable = findReusableJob(
        store,
        source,
        at,
        request.reanalyze ?? false,
      );
      if (reusable) {
        // The analysis is shared; outputs asked for now are added to the job's, and a clip
        // count chosen now replaces the job's (#259, § 3.1).
        const kept = reusable.stored.options ?? DEFAULT_JOB_OPTIONS;
        const outputs = {
          clips: kept.outputs.clips || options.outputs.clips,
          highlights: kept.outputs.highlights || options.outputs.highlights,
        };
        const clipCount =
          request.clip_count === undefined
            ? (kept.clip_count ?? null)
            : (options.clip_count ?? null);
        const clipCountChanged = (kept.clip_count ?? null) !== clipCount;
        const outputsChanged =
          outputs.clips !== kept.outputs.clips ||
          outputs.highlights !== kept.outputs.highlights;
        let next = store;
        if (outputsChanged || clipCountChanged) {
          const updated = {
            ...reusable.stored,
            options: {
              ...kept,
              outputs,
              clip_count: clipCount,
            },
          };
          next = {
            ...store,
            jobs: { ...store.jobs, [updated.job_id]: updated },
          };
          // A finished job queues the outputs it gained or the clips its new count needs now
          // (#268); a queued or running one makes everything when it finishes.
          if (reusable.state === "done" && autoExportTop > 0) {
            const queueClips =
              (outputs.clips && !kept.outputs.clips) ||
              (clipCountChanged && outputs.clips);
            const queueHighlights =
              (outputs.highlights && !kept.outputs.highlights) ||
              (clipCountChanged && outputs.highlights);
            if (queueClips || queueHighlights) {
              next = queueAutomaticOutputs(
                next,
                updated,
                at,
                autoExportTop,
                { clips: queueClips, highlights: queueHighlights },
                maxQueuedAutoRenders,
              );
            }
          }
          save(next);
        }
        return {
          job: jobNow(next, reusable.stored.job_id, at) as Job,
          created: false,
        };
      }
      return { job: insertJob(store, source, at), created: true };
    },

    async reanalyzeJob(jobId: string) {
      const store = current();
      const original = store.jobs[jobId];
      if (!original) throw JOB_NOT_FOUND();
      const at = now();
      const active = findReusableJob(store, original, at, true);
      if (active) {
        return {
          job: jobNow(store, active.stored.job_id, at) as Job,
          created: false,
        };
      }
      return { job: insertJob(store, original, at), created: true };
    },

    async getJob(jobId: string) {
      const job = jobNow(current(), jobId, now());
      if (!job) throw JOB_NOT_FOUND();
      return job;
    },

    async deleteJob(
      jobId: string,
      options?: { deleteExports?: boolean },
    ): Promise<DeleteJobResponse> {
      const store = current();
      const stored = store.jobs[jobId];
      if (!stored) throw JOB_NOT_FOUND();
      const at = now();
      const jobStarts = schedule(store.jobs);
      // The whole Library row goes (§ 3.8, #302): the job and the older analyses of the same
      // VOD, source and options hidden behind it, so none comes back.
      const key = jobSourceKey(stored);
      const members = [
        stored,
        ...Object.values(store.jobs)
          .filter(
            (entry) => entry.job_id !== jobId && jobSourceKey(entry) === key,
          )
          .sort(compareJobsNewestFirst),
      ];
      const memberIds = new Set(members.map((entry) => entry.job_id));
      const states = members.map(
        (entry) => jobAt(entry, at, jobStarts.get(entry.job_id)).state,
      );
      const renderStarts = renderSchedule(store.exports, store.highlights);
      const childExports = Object.values(store.exports)
        .filter((entry) => memberIds.has(entry.export.job_id))
        .map((entry) =>
          exportAt(entry, at, renderStarts.get(entry.export.export_id)),
        );
      const childHighlights = Object.values(store.highlights)
        .filter((entry) => memberIds.has(entry.highlights.job_id))
        .map((entry) =>
          highlightsAt(
            entry,
            at,
            renderStarts.get(entry.highlights.highlights_id),
          ),
        );
      // Only a render that is actually running blocks the delete; ones still queued are
      // cancelled with the job (§ 3.8, #187).
      if (
        states.includes("queued") ||
        states.includes("running") ||
        childExports.some((e) => e.state === "running") ||
        childHighlights.some((h) => h.state === "running")
      ) {
        throw new ApiRequestError(409, {
          code: "job_in_progress",
          message:
            "This analysis or one of its renders is still running. Wait for it to finish before deleting it.",
          details: null,
        });
      }
      const deletedFiles = options?.deleteExports
        ? childExports.filter((e) => e.state === "done").length +
          childHighlights.filter((h) => h.state === "done").length
        : 0;
      const nextJobs: Record<string, StoredJob> = {};
      for (const [id, entry] of Object.entries(store.jobs)) {
        if (memberIds.has(id)) continue;
        nextJobs[id] =
          entry.start_ms !== undefined
            ? entry
            : { ...entry, start_ms: jobStarts.get(id) };
      }
      const nextExports: Record<string, StoredExport> = {};
      for (const [id, entry] of Object.entries(store.exports)) {
        if (memberIds.has(entry.export.job_id)) continue;
        nextExports[id] =
          entry.start_ms !== undefined
            ? entry
            : { ...entry, start_ms: renderStarts.get(id) };
      }
      const nextHighlights: Record<string, StoredHighlights> = {};
      for (const [id, entry] of Object.entries(store.highlights)) {
        if (memberIds.has(entry.highlights.job_id)) continue;
        nextHighlights[id] =
          entry.start_ms !== undefined
            ? entry
            : { ...entry, start_ms: renderStarts.get(id) };
      }
      save({
        ...store,
        jobs: nextJobs,
        exports: nextExports,
        highlights: nextHighlights,
      });
      return {
        job_id: jobId,
        deleted: true,
        deleted_files: deletedFiles,
        deleted_job_ids: members.map((entry) => entry.job_id),
      };
    },

    async getResult(jobId: string) {
      return doneJob(jobId, now()).result;
    },

    async getCandidateMedia(jobId: string, candidateId: string) {
      const { stored, result } = doneJob(jobId, now());
      return mediaFor(stored, result, candidateId);
    },

    async createExport(request: CreateExportRequest) {
      // The body's shape comes first, as on the server (§ 6.1).
      const captionOptions = captionOptionsFrom(
        request.caption_options,
        "caption_options",
      );
      const { stored, result } = doneJob(request.job_id, now());
      const media = mediaFor(stored, result, request.candidate_id).export;
      if (media.status !== "available") {
        throw new ApiRequestError(409, {
          code: "media_unavailable",
          message: media.message ?? "",
          details: { reason: media.reason },
        });
      }
      if (!media.layouts.includes(request.layout)) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message: `The request is invalid: layout ${request.layout} isn't available.`,
          details: { fields: ["layout"] },
        });
      }
      checkRect(request.crop, "crop");
      checkRect(request.facecam_crop, "facecam_crop");
      if ((request.crop ?? null) !== null && request.layout === "fit") {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message:
            "The request is invalid: the fit layout shows the whole frame, so it takes no crop.",
          details: { fields: ["crop"] },
        });
      }
      if (
        (request.facecam_crop ?? null) !== null &&
        request.layout !== "stacked" &&
        request.layout !== "screenshare"
      ) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message:
            "The request is invalid: facecam_crop applies only to the stacked and screenshare layouts.",
          details: { fields: ["facecam_crop"] },
        });
      }
      checkCaptionStyle(request.caption_style);
      // Stored, echoed and compared at 4 decimals, as the server keeps them (§ 6.1).
      const crop = quantisedRect(request.crop);
      const facecamCrop = quantisedRect(request.facecam_crop);
      const min = media.min_start_s ?? 0;
      const max = media.max_end_s ?? 0;
      const longest = media.max_duration_s ?? 0;
      const duration = request.end_s - request.start_s;
      const tooShort =
        request.start_s < request.end_s &&
        duration < MIN_TRIM_DURATION_S - 1e-6;
      if (!(
        min <= request.start_s &&
        request.start_s < request.end_s &&
        request.end_s <= max &&
        duration <= longest &&
        !tooShort
      )) {
        let message =
          "The selection goes past the start or end of the video. Adjust it and try again.";
        if (request.end_s <= request.start_s) {
          message =
            "The end must come after the start. Adjust the selection and try again.";
        } else if (duration > longest) {
          message = `Clips can be at most ${longest} seconds long. Shorten the selection and try again.`;
        } else if (request.start_s < min || request.end_s > max) {
          message =
            "The selection goes past the start or end of the video. Adjust it and try again.";
        } else if (tooShort) {
          message = `Clips must be at least ${MIN_TRIM_DURATION_S} seconds long. Widen the selection and try again.`;
        }
        throw new ApiRequestError(422, {
          code: "invalid_export_bounds",
          message,
          details: {
            min_start_s: min,
            max_end_s: max,
            max_duration_s: longest,
          },
        });
      }
      const store = current();
      const at = now();
      const starts = renderSchedule(store.exports, store.highlights);
      for (const existing of Object.values(store.exports)) {
        const same = (
          [
            "job_id",
            "candidate_id",
            "start_s",
            "end_s",
            "layout",
            "captions",
          ] as const
        ).every((key) => existing.export[key] === request[key]);
        if (
          !same ||
          !sameRect(quantisedRect(existing.export.crop), crop) ||
          !sameRect(quantisedRect(existing.export.facecam_crop), facecamCrop) ||
          // The style and options only matter with captions on; null is classic (§ 6.6).
          (request.captions &&
            (captionLook(existing.export.caption_style) !==
              captionLook(request.caption_style) ||
              !sameCaptionOptions(
                existing.export.caption_options,
                captionOptions,
              )))
        ) {
          continue;
        }
        const state = exportStateAt(
          existing,
          at,
          starts.get(existing.export.export_id),
        );
        // Queued, running and finished renders are all reused (§ 6.1, #186); mock renders
        // never fail. A waiting automatic one moves up to user priority now (§ 6.1a).
        if (state === "queued" || state === "running" || state === "done") {
          const next = promoted(store, existing, state, at, (entry) => ({
            exports: { ...store.exports, [existing.export.export_id]: entry },
          }));
          return {
            export: exportNow(next, existing.export.export_id, at) as Export,
            created: false,
          };
        }
      }
      const seq = (store.next_seq ?? 0) + 1;
      const created = storedExport(
        request,
        stored.video_id,
        at,
        seq,
        crop,
        facecamCrop,
      );
      const next = {
        ...store,
        next_seq: seq,
        exports: { ...store.exports, [created.export.export_id]: created },
      };
      save(next);
      return {
        export: exportNow(next, created.export.export_id, at) as Export,
        created: true,
      };
    },

    async getArchiveStatus() {
      throw new ApiRequestError(409, {
        code: "archive_backend_required",
        message: "Connect to the local backend to download ZIP archives.",
        details: null,
      });
    },

    async getExport(exportId: string) {
      const stored = current().exports[exportId];
      if (!stored) {
        throw notFound(
          "export_not_found",
          "This export no longer exists. The server may have restarted; export the clip again.",
        );
      }
      return exportNow(current(), exportId, now()) as Export;
    },

    async createHighlights(request: CreateHighlightsRequest) {
      const captionOptions = captionOptionsFrom(
        request.caption_options,
        "caption_options",
      );
      const order =
        optionalEnum<HighlightsOrder>(
          request.order,
          ["chronological", "rank", "custom"],
          "order",
        ) ?? "chronological";
      if (
        request.count != null &&
        (!Number.isInteger(request.count) ||
          request.count < MIN_CLIP_COUNT ||
          request.count > MAX_CLIP_COUNT)
      ) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message: "The request is invalid: count must be between 1 and 20.",
          details: { fields: ["count"] },
        });
      }
      const { stored, result } = doneJob(request.job_id, now());
      const count =
        request.count ??
        (stored.options ?? DEFAULT_JOB_OPTIONS).clip_count ??
        result.clip_count ??
        10;
      let segments: HighlightsSegment[];
      if (request.segments != null) {
        if (request.segments.length === 0) {
          throw new ApiRequestError(422, {
            code: "invalid_request",
            message: "The request is invalid: segments can't be empty.",
            details: { fields: ["segments"] },
          });
        }
        if (request.segments.length > 20) {
          throw new ApiRequestError(422, {
            code: "invalid_request",
            message:
              "The request is invalid: a highlights video needs 1 to 20 segments.",
            details: { fields: ["segments"] },
          });
        }
        segments = [...request.segments];
      } else {
        segments = result.candidates.slice(0, count).map((candidate) => ({
          candidate_id: candidate.candidate_id,
          start_s: candidate.start_s,
          end_s: candidate.end_s,
        }));
        if (segments.length === 0) {
          throw new ApiRequestError(422, {
            code: "invalid_highlights_bounds",
            message:
              "This analysis has no moments to put in a highlights video.",
            details: {
              segment_index: null,
              max_duration_s: 90,
              max_total_duration_s: 900,
            },
          });
        }
      }
      // The contract's check order (§ 7.1): every segment's candidate, then export
      // availability for those candidates, then the bounds on the resolved, ordered list.
      const byId = new Map(result.candidates.map((c) => [c.candidate_id, c]));
      for (const segment of segments) {
        if (!byId.has(segment.candidate_id)) {
          throw notFound(
            "candidate_not_found",
            `The analysis has no candidate ${segment.candidate_id}.`,
          );
        }
      }
      for (const segment of segments) {
        const media = mediaFor(stored, result, segment.candidate_id).export;
        if (media.status !== "available") {
          throw new ApiRequestError(409, {
            code: "media_unavailable",
            message: media.message ?? "",
            details: { reason: media.reason },
          });
        }
      }
      checkCaptionStyle(request.caption_style);
      const rank = (id: string) =>
        byId.get(id)?.rank ?? Number.MAX_SAFE_INTEGER;
      // `custom` keeps the segments in the order they were sent (§ 7.1).
      if (order !== "custom") {
        segments.sort((a, b) =>
          order === "rank"
            ? rank(a.candidate_id) - rank(b.candidate_id) ||
              a.start_s - b.start_s
            : a.start_s - b.start_s ||
              a.end_s - b.end_s ||
              rank(a.candidate_id) - rank(b.candidate_id),
        );
      }
      for (const [index, segment] of segments.entries()) {
        const media = mediaFor(stored, result, segment.candidate_id).export;
        const min = media.min_start_s ?? 0;
        const max = media.max_end_s ?? 0;
        const longest = media.max_duration_s ?? 0;
        if (!(
          min <= segment.start_s &&
          segment.start_s < segment.end_s &&
          segment.end_s <= max &&
          segment.end_s - segment.start_s <= longest
        )) {
          throw new ApiRequestError(422, {
            code: "invalid_highlights_bounds",
            message:
              "Each moment can be at most 90 seconds long and must stay inside the video. " +
              "Adjust the selection and try again.",
            details: {
              segment_index: index,
              max_duration_s: longest,
              max_total_duration_s: 900,
            },
          });
        }
      }
      const total = segments.reduce(
        (sum, segment) => sum + (segment.end_s - segment.start_s),
        0,
      );
      if (total > 900) {
        throw new ApiRequestError(422, {
          code: "invalid_highlights_bounds",
          message:
            "The moments run over 15 minutes together. Untick some and try again.",
          details: {
            segment_index: null,
            max_duration_s: 90,
            max_total_duration_s: 900,
          },
        });
      }
      const captions = request.captions ?? false;
      const captionStyle = request.caption_style ?? null;
      const store = current();
      const at = now();
      const starts = renderSchedule(store.exports, store.highlights);
      for (const existing of Object.values(store.highlights)) {
        const same =
          existing.highlights.job_id === request.job_id &&
          existing.highlights.order === order &&
          existing.highlights.captions === captions &&
          (!captions ||
            (captionLook(existing.highlights.caption_style) ===
              captionLook(captionStyle) &&
              sameCaptionOptions(
                existing.highlights.caption_options,
                captionOptions,
              ))) &&
          existing.highlights.segments.length === segments.length &&
          existing.highlights.segments.every(
            (segment, i) =>
              segment.candidate_id === segments[i].candidate_id &&
              segment.start_s === segments[i].start_s &&
              segment.end_s === segments[i].end_s,
          );
        if (!same) continue;
        const state = highlightsStateAt(
          existing,
          at,
          starts.get(existing.highlights.highlights_id),
        );
        // Queued, running and finished videos are all reused (§ 7.1, #230); mock renders
        // never fail. A waiting automatic one moves up to user priority now (§ 6.1a).
        if (state === "queued" || state === "running" || state === "done") {
          const next = promoted(store, existing, state, at, (entry) => ({
            highlights: {
              ...store.highlights,
              [existing.highlights.highlights_id]: entry,
            },
          }));
          return {
            highlights: highlightsNow(
              next,
              existing.highlights.highlights_id,
              at,
            ) as HighlightsVideo,
            created: false,
          };
        }
      }
      const seq = (store.next_seq ?? 0) + 1;
      const created = storedHighlights(
        request.job_id,
        stored.video_id,
        segments,
        order,
        captions,
        captionStyle,
        at,
        seq,
        captionOptions,
      );
      const next = {
        ...store,
        next_seq: seq,
        highlights: {
          ...store.highlights,
          [created.highlights.highlights_id]: created,
        },
      };
      save(next);
      return {
        highlights: highlightsNow(
          next,
          created.highlights.highlights_id,
          at,
        ) as HighlightsVideo,
        created: true,
      };
    },

    async getHighlights(highlightsId: string) {
      const video = highlightsNow(current(), highlightsId, now());
      if (!video) {
        throw notFound(
          "highlights_not_found",
          "This highlights video no longer exists. The server may have restarted; make it again.",
        );
      }
      return video;
    },

    async lookupVod(vod: string): Promise<VodInfo> {
      const videoId = parseVod(vod);
      if (videoId === null) {
        throw new ApiRequestError(422, {
          code: "invalid_vod_link",
          message: INVALID_VOD_MESSAGE,
          details: null,
        });
      }
      const failure = LOOKUP_FAILURES[videoId];
      if (failure) throw new ApiRequestError(failure.status, failure.error);
      const info = mockVodInfo(videoId);
      if (info === null) {
        throw notFound(
          "vod_unavailable",
          "This VOD isn't available on Twitch. It may have been deleted, expired or made private.",
        );
      }
      const store = current();
      const at = now();
      const done = doneJobsWithTimes(store, at).get(videoId);
      return {
        ...info,
        existing_job_id: done?.jobId ?? null,
        existing_job_finished_at: done?.finishedAt ?? null,
        active_job_id: activeJobsByVideo(store, at).get(videoId) ?? null,
      };
    },

    async getFraming(jobId: string, candidateId: string): Promise<Framing> {
      const { stored, result } = doneJob(jobId, now());
      const candidate = findCandidate(result, candidateId);
      return mockFraming(hasVideo(stored), candidate);
    },

    async getClipCaptions(
      jobId: string,
      candidateId: string,
    ): Promise<ClipCaptions> {
      // The mock's renders have no speech to show (§ 11): the editor keeps its labelled sample.
      // While a captioned export of the clip is queued or rendering it says `preparing`, as the
      // server does (#349), so the editor's polling runs against the mock too.
      const at = now();
      const { result } = doneJob(jobId, at);
      findCandidate(result, candidateId);
      const store = current();
      const schedule = renderSchedule(store.exports, store.highlights);
      const rendering = Object.values(store.exports).some(
        (entry) =>
          entry.export.job_id === jobId &&
          entry.export.candidate_id === candidateId &&
          entry.export.captions &&
          exportStateAt(entry, at, schedule.get(entry.export.export_id)) !==
            "done",
      );
      return {
        status: rendering ? "preparing" : "none",
        export_id: null,
        start_s: null,
        end_s: null,
        lines: [],
      };
    },

    async getClipTimeline(
      jobId: string,
      candidateId: string,
      params?: ClipTimelineParams,
    ): Promise<ClipTimeline> {
      const at = now();
      const { stored, result } = doneJob(jobId, at);
      const candidate = findCandidate(result, candidateId);
      const duration = result.vod.duration_s;
      for (const [field, value] of [
        ["start_s", params?.start_s],
        ["end_s", params?.end_s],
      ] as const) {
        if (
          value !== undefined &&
          (typeof value !== "number" || !Number.isFinite(value))
        ) {
          throw invalidRequest(
            `query.${field}`,
            `${field} must be a finite number`,
          );
        }
      }
      const requestedStart =
        params?.start_s ??
        Math.max(0, candidate.start_s - TIMELINE_DEFAULT_MARGIN_S);
      const requestedEnd =
        params?.end_s ??
        Math.min(duration, candidate.end_s + TIMELINE_DEFAULT_MARGIN_S);
      if (
        !Number.isFinite(requestedStart) ||
        !Number.isFinite(requestedEnd) ||
        !(
          0 <= requestedStart &&
          requestedStart < requestedEnd &&
          requestedEnd <= duration
        ) ||
        requestedEnd - requestedStart > MAX_TIMELINE_SPAN_S
      ) {
        throw new ApiRequestError(422, {
          code: "invalid_timeline_bounds",
          message:
            "The timeline has to stay inside the VOD and cover at most 10 minutes.",
          details: { duration_s: duration, max_span_s: MAX_TIMELINE_SPAN_S },
        });
      }
      const media = mediaFor(stored, result, candidateId);
      const bounds: [number, number] | null =
        media.export.min_start_s !== null && media.export.max_end_s !== null
          ? [media.export.min_start_s, media.export.max_end_s]
          : null;
      const served = servedTimelineSpan(
        requestedStart,
        requestedEnd,
        candidate,
        bounds,
      );
      if (served === null) {
        throw new ApiRequestError(422, {
          code: "invalid_timeline_bounds",
          message:
            "The timeline has to overlap the part of the VOD this clip can be trimmed in.",
          details: {
            duration_s: duration,
            max_span_s: MAX_TIMELINE_SPAN_S,
            min_start_s: bounds?.[0] ?? null,
            max_end_s: bounds?.[1] ?? null,
          },
        });
      }
      const [start, end] = served;
      const step = timelineStepS(end - start);
      const points = timelinePoints(end - start, step);
      const { waveform, chat } = mockTimelineSeries(
        result,
        start,
        step,
        points,
      );
      return {
        status: "ready",
        message: null,
        start_s: start,
        end_s: end,
        step_s: step,
        waveform,
        chat,
        filmstrip: hasVideo(stored)
          ? mockFilmstrip(`${jobId}|${start}|${end}`, start, end, at)
          : {
              ...NO_FILMSTRIP,
              reason: media.preview.reason,
              message: media.preview.message,
            },
      };
    },

    async getProfiles(): Promise<ProfileSettings> {
      return structuredClone(current().profiles ?? defaultProfiles());
    },

    async updateProfiles(
      request: UpdateProfilesRequest,
    ): Promise<ProfileSettings> {
      const settings = checkedProfiles(request);
      save({ ...current(), profiles: settings });
      return structuredClone(settings);
    },

    resolveUrl(url: string) {
      return url; // the mock's files are served by the app itself
    },
  } satisfies ApiClient;
  return client;
}

/** Forget every mock job, upload, export and highlights video (tests). */
export function resetMockStore(): void {
  save({
    jobs: {},
    uploads: {},
    exports: {},
    highlights: {},
    next_seq: 0,
    profiles: null,
  });
  filmstripRequests.clear();
}

// --- UI overhaul mock data (#259) ------------------------------------------------------------
// The same scenarios as `autoclipper serve --jobs mock` (contract § 11). Image URLs are small
// generated SVG `data:` URLs, so the mock needs no files.

/** A job's options when it was created without any (§ 3.1). */
export const DEFAULT_JOB_OPTIONS: JobOptions = {
  range_start_s: null,
  range_end_s: null,
  clip_length: "auto",
  clip_count: null,
  outputs: { clips: true, highlights: false },
  layout: null,
  caption_style: null,
  captions: null,
};

/** The providers the mock's AI helper settings list, like the server's (§ 9.11). */
const MOCK_AI_PROVIDERS: readonly AiProvider[] = [
  {
    provider: "deepseek",
    label: "DeepSeek",
    model_label: "DeepSeek V4.1 Flash",
  },
];

/** What the mock's `Health.layouts` lists; job and profile layouts must be one of them. */
const LAYOUTS: readonly string[] = [
  "center_crop",
  "stacked",
  "fit",
  "screenshare",
];

function invalidRequest(field: string, what: string): ApiRequestError {
  return new ApiRequestError(422, {
    code: "invalid_request",
    message: `The request is invalid: ${what}.`,
    details: { fields: [field] },
  });
}

function optionalNumber(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidRequest(field, `${field} has an invalid value`);
  }
  return value;
}

function optionalEnum<T extends string>(
  value: unknown,
  allowed: readonly string[],
  field: string,
): T | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw invalidRequest(field, `${field} has an invalid value`);
  }
  return value as T;
}

function optionalBoolean(value: unknown, field: string): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    throw invalidRequest(field, `${field} must be true or false`);
  }
  return value;
}

function outputsFrom(value: unknown, field: string): JobOptions["outputs"] {
  if (value === undefined) return { ...DEFAULT_JOB_OPTIONS.outputs };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidRequest(field, `${field} has an invalid value`);
  }
  const outputs = value as Record<string, unknown>;
  for (const key of Object.keys(outputs)) {
    if (key !== "clips" && key !== "highlights") {
      throw invalidRequest(
        `${field}.${key}`,
        `${field}.${key} isn't a known field`,
      );
    }
  }
  return {
    clips: optionalBoolean(outputs.clips, `${field}.clips`) ?? true,
    highlights:
      optionalBoolean(outputs.highlights, `${field}.highlights`) ?? false,
  };
}

/** The job options a create request asks for, checked like the server (§ 3.1). */
function roundMs(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

function clipCountFrom(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_CLIP_COUNT ||
    value > MAX_CLIP_COUNT
  ) {
    throw invalidRequest(
      "clip_count",
      `clip_count must be an integer from ${MIN_CLIP_COUNT} to ${MAX_CLIP_COUNT}`,
    );
  }
  return value;
}

/** The job options a create request asks for, checked like the server (§ 3.1). */
function jobOptionsFrom(request: CreateJobRequest): JobOptions {
  const start = optionalNumber(request.range_start_s, "range_start_s");
  const end = optionalNumber(request.range_end_s, "range_end_s");
  // Rounded first, like the server, so a start that rounds to 0 means "from the start" too.
  const roundedStart = roundMs(start);
  const options: JobOptions = {
    range_start_s: roundedStart === 0 ? null : roundedStart,
    range_end_s: roundMs(end),
    clip_length:
      optionalEnum(
        request.clip_length,
        Object.keys(CLIP_LENGTHS_S),
        "clip_length",
      ) ?? "auto",
    clip_count: clipCountFrom(request.clip_count),
    outputs: outputsFrom(request.outputs, "outputs"),
    layout: optionalEnum(request.layout, LAYOUTS, "layout"),
    caption_style: optionalEnum(
      request.caption_style,
      CAPTION_STYLES,
      "caption_style",
    ),
    captions: optionalBoolean(request.captions, "captions"),
  };
  // Echoed only when it changes something, so jobs read like they did before #302.
  const captionOptions = captionOptionsFrom(
    request.caption_options,
    "caption_options",
  );
  if (captionOptions) options.caption_options = captionOptions;
  let message: string | null = null;
  if (start !== null && start < 0) {
    message = "The range can't start before the beginning of the VOD.";
  } else if (start !== null && end !== null && end <= start) {
    message = "The range has to end after it starts.";
  } else if (end !== null && end - (start ?? 0) < MIN_RANGE_S) {
    message = "Pick a range of at least one minute.";
  }
  if (message !== null) {
    throw new ApiRequestError(422, {
      code: "invalid_range",
      message,
      details: { min_range_s: MIN_RANGE_S },
    });
  }
  return options;
}

function checkCaptionStyle(style: unknown): void {
  optionalEnum<CaptionStyle>(style, CAPTION_STYLES, "caption_style");
}

const CAPTION_OPTION_FIELDS: readonly (keyof CaptionOptions)[] = [
  "text_color",
  "stroke_color",
  "highlight_color",
  "placement",
  "placement_y",
];

/**
 * Caption options checked and normalized like the server's (§ 6.6a, #302): `#RRGGBB` colours
 * upper-cased, a placement from `CAPTION_PLACEMENTS` (`bottom`, from before #353, is none),
 * `placement_y` a number from 0 to 1, and null when nothing is set. A bad value is `422
 * invalid_request` naming e.g. `caption_options.text_color`.
 */
export function captionOptionsFrom(
  value: unknown,
  field: string,
): CaptionOptions | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw invalidRequest(field, `${field} has an invalid value`);
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(CAPTION_OPTION_FIELDS as readonly string[]).includes(key)) {
      throw invalidRequest(
        `${field}.${key}`,
        `${field}.${key} isn't a known field`,
      );
    }
  }
  const color = (key: "text_color" | "stroke_color" | "highlight_color") => {
    const given = raw[key];
    if (given === undefined || given === null) return null;
    if (typeof given !== "string" || !CAPTION_COLOR_PATTERN.test(given)) {
      throw invalidRequest(
        `${field}.${key}`,
        `${field}.${key} has an invalid value`,
      );
    }
    return given.toUpperCase();
  };
  const placementY = raw.placement_y;
  let placementYValue: number | null = null;
  if (placementY !== undefined && placementY !== null) {
    if (
      typeof placementY !== "number" ||
      !Number.isFinite(placementY) ||
      placementY < 0 ||
      placementY > 1
    ) {
      throw invalidRequest(
        `${field}.placement_y`,
        `${field}.placement_y must be a number from 0 to 1`,
      );
    }
    placementYValue = placementY;
  }
  const options: CaptionOptions = {
    text_color: color("text_color"),
    stroke_color: color("stroke_color"),
    highlight_color: color("highlight_color"),
    // `bottom` (offered before #353) is the style's own height, as on the server.
    placement: optionalEnum<CaptionPlacement>(
      raw.placement === LEGACY_BOTTOM_PLACEMENT ? null : raw.placement,
      CAPTION_PLACEMENTS,
      `${field}.placement`,
    ),
    placement_y: placementYValue,
  };
  return CAPTION_OPTION_FIELDS.every((key) => options[key] === null)
    ? null
    : options;
}

/** Whether two renders' caption options are the same look; missing and null are both none. */
function sameCaptionOptions(a: unknown, b: unknown): boolean {
  const left = captionOptionsFrom(a ?? null, "caption_options");
  const right = captionOptionsFrom(b ?? null, "caption_options");
  if (left === null || right === null) return left === right;
  return CAPTION_OPTION_FIELDS.every((key) => left[key] === right[key]);
}

/** The style a render uses: `null` (or none) is classic (§ 6.6). */
function captionLook(
  style: OpenCaptionStyle | null | undefined,
): OpenCaptionStyle {
  return style ?? "classic";
}

/** `422 invalid_request` unless `rect` is null or a rectangle inside the frame (§ 6.1). */
function checkRect(rect: Rect | null | undefined, field: string): void {
  if (rect === undefined || rect === null) return;
  const { x, y, w, h } = rect;
  const numbers = [x, y, w, h].every(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
  if (
    !numbers ||
    x < 0 ||
    y < 0 ||
    w < MIN_RECT_SIZE ||
    h < MIN_RECT_SIZE ||
    x + w > 1 + 1e-6 ||
    y + h > 1 + 1e-6
  ) {
    throw invalidRequest(field, `${field} must stay inside the frame`);
  }
}

/** `value` to 4 decimals, halves up, with the server's float operations (§ 6.1). */
function quantised(value: number): number {
  return Math.floor(value * 10_000 + 0.5) / 10_000;
}

/** `rect` as the server stores it: 4 decimals, moved back inside the frame if rounding pushed it out. */
function quantisedRect(rect: Rect | null | undefined): Rect | null {
  if (rect === undefined || rect === null) return null;
  const w = quantised(rect.w);
  const h = quantised(rect.h);
  return {
    x: Math.min(quantised(rect.x), quantised(1 - w)),
    y: Math.min(quantised(rect.y), quantised(1 - h)),
    w,
    h,
  };
}

function sameRect(
  a: Rect | null | undefined,
  b: Rect | null | undefined,
): boolean {
  if (!a || !b) return (a ?? null) === (b ?? null);
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function findCandidate(result: AnalysisResult, candidateId: string) {
  const candidate = result.candidates.find(
    (c) => c.candidate_id === candidateId,
  );
  if (!candidate) {
    throw notFound(
      "candidate_not_found",
      "This moment isn't part of the analysis.",
    );
  }
  return candidate;
}

/** Where a job's video comes from (§ 3.2): its `video_path`, an upload, or downloads. */
function videoSource(stored: StoredJob): VideoSource {
  if (stored.video_path !== null) return "file";
  return (stored.upload_id ?? null) !== null ? "upload" : "download";
}

/** Whether a job has its own video file: a `video_path` or an upload. */
function hasVideoFile(stored: StoredJob): boolean {
  return stored.video_path !== null || (stored.upload_id ?? null) !== null;
}

/** Whether the mock has video for a job: every VOD but 9000000007, unless it has a file. */
function hasVideo(stored: StoredJob): boolean {
  const hasLocalSource =
    stored.video_path !== null || (stored.upload_id ?? null) !== null;
  return stored.video_id !== NO_MEDIA_VIDEO_ID || hasLocalSource;
}

function hue(text: string): number {
  let sum = 0;
  for (const char of text) sum += char.codePointAt(0) ?? 0;
  return (sum * 37) % 360;
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** A made-up channel avatar: the login's first letters on a colour from its name. */
export function mockAvatarUrl(login: string): string {
  const initials = escapeXml(
    login.replace(/^_+/, "").slice(0, 2).toUpperCase() || "?",
  );
  return svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">` +
      `<rect width="96" height="96" fill="hsl(${hue(login)} 55% 42%)"/>` +
      `<text x="48" y="60" font-family="sans-serif" font-size="36" font-weight="700" ` +
      `text-anchor="middle" fill="#ffffff">${initials}</text></svg>`,
  );
}

/**
 * The baseline of a mock thumbnail's title in its 320x180 picture: the upper part, clear of the
 * middle where tiles draw a status pill, the facecam box in the bottom left and the length badge
 * in the bottom right (as the mock backend draws it).
 */
export const MOCK_THUMBNAIL_TITLE_Y = 52;

/** A made-up 320x180 VOD thumbnail: a gradient, the title near the top and a facecam box. */
export function mockThumbnailUrl(videoId: string, title: string): string {
  const h = hue(videoId);
  return svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="hsl(${h} 45% 30%)"/>` +
      `<stop offset="1" stop-color="hsl(${(h + 60) % 360} 50% 16%)"/>` +
      `</linearGradient></defs><rect width="320" height="180" fill="url(#g)"/>` +
      `<rect x="8" y="114" width="80" height="58" rx="4" fill="#000000" fill-opacity="0.35" ` +
      `stroke="#ffffff" stroke-opacity="0.5"/>` +
      `<text x="160" y="${MOCK_THUMBNAIL_TITLE_Y}" font-family="sans-serif" font-size="18" ` +
      `font-weight="700" ` +
      `text-anchor="middle" fill="#ffffff">${escapeXml(title)}</text></svg>`,
  );
}

const MOCK_LOGINS: Readonly<Record<string, string>> = {
  "9100000001": "user_001",
  [MOCK_YOUTUBE_CHANNEL_ID]: "mock_videos",
};

/** The VOD a mock scenario describes, or null for the one Twitch doesn't have (§ 11). */
function mockVodInfo(videoId: string): Omit<VodInfo, "existing_job_id"> | null {
  const scenario = scenarioFor(videoId);
  let vod = scenario.result?.vod;
  if (!vod) {
    if (scenario.error?.code === "vod_unavailable") return null;
    vod = {
      video_id: videoId,
      title: `Synthetic stream ${videoId.at(-1)}`,
      broadcaster_id: "9100000001",
      broadcaster_display_name: "user_001",
      duration_s: 360,
      created_at: "2026-10-12T18:00:00Z",
    };
  }
  const login =
    MOCK_LOGINS[vod.broadcaster_id] ??
    vod.broadcaster_display_name.toLowerCase();
  return {
    video_id: videoId,
    title: vod.title,
    broadcaster_id: vod.broadcaster_id,
    broadcaster_login: login,
    broadcaster_display_name: vod.broadcaster_display_name,
    profile_image_url: mockAvatarUrl(login),
    created_at: vod.created_at,
    duration_s: vod.duration_s,
    thumbnail_url: mockThumbnailUrl(videoId, vod.title),
  };
}

/** VOD IDs whose lookup fails in mock mode (§ 11); their jobs behave like any other ID's. */
const LOOKUP_FAILURES: Readonly<
  Record<string, { status: number; error: ApiError }>
> = {
  "9000000090": {
    status: 503,
    error: {
      code: "twitch_credentials_missing",
      message:
        "Twitch API credentials aren't configured on this server. Add your Twitch keys in Settings, or set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in .env, to look up VODs.",
      details: { missing: ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"] },
    },
  },
  "9000000091": {
    status: 502,
    error: {
      code: "upstream_unavailable",
      message: "Twitch isn't responding right now. Try again in a moment.",
      details: null,
    },
  },
  "9000000093": {
    status: 422,
    error: {
      code: "vod_unsupported",
      message:
        "This stream is still live. Analyze the VOD once the stream has ended.",
      details: { reason: "live" },
    },
  },
  "9000000092": {
    status: 422,
    error: {
      code: "vod_unsupported",
      message:
        "This video is a highlight or upload. AutoClipper analyzes past broadcasts only.",
      details: null,
    },
  },
};

/** Share of the output height a `stacked` export's facecam pane gets with crop overrides. */
export const STACKED_FACECAM_FRACTION = 0.35;

/** Where the mock's streamer sits: a webcam box in the bottom-left of a 1080p frame. */
export const MOCK_FACECAM: Rect = { x: 0.02, y: 0.64, w: 0.25, h: 0.32 };

/** The streamer's face in the upper middle of that webcam, as a detection finds it (§ 11). */
export const MOCK_FACE: Rect = { x: 0.09, y: 0.67, w: 0.11, h: 0.16 };

/**
 * The mock's framing of a candidate (§ 6.7, § 11): a detected bottom-left facecam on screen
 * throughout the candidate, so a `stacked` render is one `facecam` part (#313), found in the clip
 * rather than remembered.
 */
function mockFraming(
  videoAvailable: boolean,
  candidate: Pick<Candidate, "start_s" | "end_s">,
): Framing {
  if (!videoAvailable) {
    return {
      status: "unavailable",
      source_width: null,
      source_height: null,
      facecam: null,
      facecam_source: null,
      face: null,
      default_layout: "center_crop",
      stacked_facecam_fraction: STACKED_FACECAM_FRACTION,
      message:
        "The framing can't be shown: this VOD's video isn't available. Analyze it again with the video file to adjust the crop.",
      parts: null,
      facecam_remembered: null,
    };
  }
  return {
    status: "ready",
    source_width: 1920,
    source_height: 1080,
    facecam: { ...MOCK_FACECAM },
    facecam_source: "detected",
    face: { ...MOCK_FACE },
    default_layout: "stacked",
    stacked_facecam_fraction: STACKED_FACECAM_FRACTION,
    message: null,
    parts: [
      { start_s: candidate.start_s, end_s: candidate.end_s, kind: "facecam" },
    ],
    facecam_remembered: null,
  };
}

const MAX_TIMELINE_SPAN_S = 600;
/** The longest span a timeline response covers: twice the longest export (§ 6.8). */
export const MAX_TIMELINE_SERVED_S = 180;
const TIMELINE_DEFAULT_MARGIN_S = 30;
const TIMELINE_STEPS_S = [0.1, 0.25, 0.5, 1];
const FILMSTRIP_TILE_WIDTH = 160;
const FILMSTRIP_TILE_HEIGHT = 90;

/** Seconds per waveform and chat point: the finest step keeping at most 1000 (§ 6.8). */
export function timelineStepS(spanS: number): number {
  return (
    TIMELINE_STEPS_S.find((step) => Math.ceil(spanS / step - 1e-9) <= 1000) ?? 1
  );
}

function timelinePoints(spanS: number, stepS: number): number {
  return Math.max(1, Math.ceil(spanS / stepS - 1e-9));
}

/**
 * The part of a requested timeline span a response covers (§ 6.8): cut to the candidate's
 * export bounds (when known), then to 180 s centred on the clip where the span allows.
 * Null when the span and the bounds don't overlap.
 */
export function servedTimelineSpan(
  startS: number,
  endS: number,
  clip: { start_s: number; end_s: number },
  bounds: [number, number] | null,
): [number, number] | null {
  let start = startS;
  let end = endS;
  if (bounds !== null) {
    start = Math.max(start, bounds[0]);
    end = Math.min(end, bounds[1]);
    if (!(start < end)) return null;
  }
  if (end - start <= MAX_TIMELINE_SERVED_S) return [start, end];
  const middle = (clip.start_s + clip.end_s) / 2;
  const cut = Math.min(
    Math.max(start, middle - MAX_TIMELINE_SERVED_S / 2),
    end - MAX_TIMELINE_SERVED_S,
  );
  return [cut, cut + MAX_TIMELINE_SERVED_S];
}

/** One filmstrip tile per ~4 s, 2-30 tiles, each in the middle of its slice (§ 6.8). */
export function filmstripFrameTimes(startS: number, endS: number): number[] {
  const span = endS - startS;
  const count = Math.min(30, Math.max(2, Math.ceil(span / 4)));
  const slice = span / count;
  return Array.from(
    { length: count },
    (_, k) => Math.round((startS + (k + 0.5) * slice) * 1000) / 1000,
  );
}

function noise(t: number): number {
  const value = Math.sin(t * 12.9898 + 78.233) * 43758.5453;
  return value - Math.floor(value);
}

function activityAt<T>(series: T[], stepS: number, t: number): T {
  const index = Math.min(series.length - 1, Math.max(0, Math.floor(t / stepS)));
  return series[index];
}

/**
 * Made-up waveform peaks (0-1) and chat rates that follow the result's activity, so a loud or
 * busy moment there is loud or busy here, with speech-like wobble on top.
 */
function mockTimelineSeries(
  result: AnalysisResult,
  startS: number,
  stepS: number,
  points: number,
): Pick<ClipTimeline, "waveform" | "chat"> {
  const activity = result.activity;
  if (!activity) return { waveform: null, chat: null };
  const times = Array.from(
    { length: points },
    (_, i) => startS + (i + 0.5) * stepS,
  );
  const round = (value: number, digits: number) =>
    Math.round(value * 10 ** digits) / 10 ** digits;
  const loudness = activity.loudness;
  const waveform = loudness
    ? times.map((t) => {
        const db = activityAt(loudness, activity.step_s, t);
        const level =
          db === null ? 0 : Math.min(1, Math.max(0, (db + 60) / 45));
        const envelope =
          0.35 +
          0.65 * Math.abs(Math.sin(t * 5.1)) * (0.7 + 0.3 * Math.sin(t * 1.3));
        return round(
          Math.min(1, level * envelope * (0.85 + 0.3 * noise(t))),
          3,
        );
      })
    : null;
  const rates = activity.chat;
  const chat = rates
    ? times.map((t) => {
        const rate = activityAt(rates, activity.step_s, t);
        return rate === null
          ? null
          : round(rate * (0.6 + 0.8 * noise(t + 0.37)), 2);
      })
    : null;
  return { waveform, chat };
}

const NO_FILMSTRIP: Filmstrip = {
  status: "unavailable",
  url: null,
  frame_count: 0,
  frame_times_s: [],
  tile_width: null,
  tile_height: null,
  reason: null,
  message: null,
};

/** When each timeline span's filmstrip was first asked for; it's "built" one render step later. */
const filmstripRequests = new Map<string, number>();

function timecode(seconds: number): string {
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** A horizontal SVG sprite with one test-pattern tile per frame time, labelled with it. */
function filmstripSprite(times: number[]): string {
  const w = FILMSTRIP_TILE_WIDTH;
  const h = FILMSTRIP_TILE_HEIGHT;
  const tiles = times
    .map((t, i) => {
      const x = i * w;
      const bar = (t * 16) % w;
      return (
        `<rect x="${x}" width="${w}" height="${h}" fill="hsl(${Math.round(t * 3) % 360} 40% 28%)"/>` +
        `<rect x="${x + 6}" y="${h - 34}" width="40" height="28" fill="#000" fill-opacity="0.4"/>` +
        `<rect x="${x + bar}" y="0" width="3" height="${h}" fill="#fff" fill-opacity="0.35"/>` +
        `<text x="${x + w - 6}" y="16" font-family="sans-serif" font-size="12" text-anchor="end" fill="#fff">${timecode(t)}</text>`
      );
    })
    .join("");
  return svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w * times.length}" height="${h}">${tiles}</svg>`,
  );
}

function mockFilmstrip(
  key: string,
  startS: number,
  endS: number,
  at: number,
): Filmstrip {
  const first = filmstripRequests.get(key) ?? at;
  filmstripRequests.set(key, first);
  const times = filmstripFrameTimes(startS, endS);
  const ready = at - first >= MOCK_RENDER_STEP_MS;
  return {
    status: ready ? "ready" : "preparing",
    url: ready ? filmstripSprite(times) : null,
    frame_count: times.length,
    frame_times_s: times,
    tile_width: FILMSTRIP_TILE_WIDTH,
    tile_height: FILMSTRIP_TILE_HEIGHT,
    reason: null,
    message: null,
  };
}

/** The seeded profiles (§ 9.10). */
export const BUILTIN_PROFILES: readonly Profile[] = [
  {
    profile_id: "clips",
    name: "Clips",
    builtin: true,
    outputs: { clips: true, highlights: false },
    layout: "stacked",
    caption_style: "classic",
    captions: true,
    clip_length: "auto",
  },
  {
    profile_id: "clips_highlights",
    name: "Clips + highlights",
    builtin: true,
    outputs: { clips: true, highlights: true },
    layout: "stacked",
    caption_style: "classic",
    captions: true,
    clip_length: "auto",
  },
  {
    profile_id: "highlights",
    name: "Highlights",
    builtin: true,
    outputs: { clips: false, highlights: true },
    layout: "stacked",
    caption_style: "classic",
    captions: true,
    clip_length: "auto",
  },
];

function defaultProfiles(): ProfileSettings {
  return {
    profiles: structuredClone([...BUILTIN_PROFILES]),
    default_profile_id: "clips",
  };
}

const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROFILE_FIELDS = new Set([
  "profile_id",
  "name",
  "builtin",
  "outputs",
  "layout",
  "caption_style",
  "captions",
  "clip_length",
  "caption_options",
]);

function profileFrom(raw: unknown, index: number): Profile {
  const field = (name: string) => `profiles.${index}.${name}`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalidRequest(
      `profiles.${index}`,
      `profiles.${index} has an invalid value`,
    );
  }
  const profile = raw as Record<string, unknown>;
  for (const key of Object.keys(profile)) {
    if (!PROFILE_FIELDS.has(key)) {
      throw invalidRequest(field(key), `${field(key)} isn't a known field`);
    }
  }
  if (
    typeof profile.profile_id !== "string" ||
    !PROFILE_ID.test(profile.profile_id)
  ) {
    throw invalidRequest(
      field("profile_id"),
      `${field("profile_id")} has an invalid value`,
    );
  }
  const name = typeof profile.name === "string" ? profile.name.trim() : "";
  if (name.length === 0 || name.length > 40) {
    throw invalidRequest(
      field("name"),
      `${field("name")} has an invalid value`,
    );
  }
  return {
    profile_id: profile.profile_id,
    name,
    builtin: optionalBoolean(profile.builtin, field("builtin")) ?? false,
    outputs: outputsFrom(profile.outputs, field("outputs")),
    layout: optionalEnum(profile.layout, LAYOUTS, field("layout")),
    caption_style: optionalEnum(
      profile.caption_style,
      CAPTION_STYLES,
      field("caption_style"),
    ),
    captions: optionalBoolean(profile.captions, field("captions")),
    clip_length:
      optionalEnum(
        profile.clip_length,
        Object.keys(CLIP_LENGTHS_S),
        field("clip_length"),
      ) ?? "auto",
    // Like a job's, kept only when it changes something (#302).
    ...withCaptionOptions(
      captionOptionsFrom(profile.caption_options, field("caption_options")),
    ),
  };
}

function withCaptionOptions(options: CaptionOptions | null): {
  caption_options?: CaptionOptions;
} {
  return options ? { caption_options: options } : {};
}

/** The profiles to save, checked like the server: shape first, then the rules (§ 9.10). */
function checkedProfiles(request: UpdateProfilesRequest): ProfileSettings {
  if (
    !Array.isArray(request.profiles) ||
    request.profiles.length < 1 ||
    request.profiles.length > MAX_PROFILES
  ) {
    throw invalidRequest(
      "profiles",
      `profiles needs 1 to ${MAX_PROFILES} profiles`,
    );
  }
  if (
    typeof request.default_profile_id !== "string" ||
    !PROFILE_ID.test(request.default_profile_id)
  ) {
    throw invalidRequest(
      "default_profile_id",
      "default_profile_id has an invalid value",
    );
  }
  const profiles = request.profiles.map(profileFrom);
  const ids = profiles.map((p) => p.profile_id);
  let problem: [string, string] | null = null;
  if (new Set(ids).size !== ids.length) {
    problem = ["duplicate_profile_id", "Two profiles have the same ID."];
  } else if (
    profiles.some(
      (p) => BUILTIN_PROFILE_IDS.includes(p.profile_id) !== p.builtin,
    )
  ) {
    problem = [
      "builtin_mismatch",
      "Only the Clips, Clips + highlights and Highlights profiles are built in.",
    ];
  } else if (BUILTIN_PROFILE_IDS.some((id) => !ids.includes(id))) {
    problem = [
      "builtin_profile_missing",
      "Built-in profiles can be edited but not deleted.",
    ];
  } else if (!ids.includes(request.default_profile_id)) {
    problem = [
      "unknown_default_profile",
      "The default profile isn't in the list.",
    ];
  }
  if (problem !== null) {
    throw new ApiRequestError(422, {
      code: "invalid_profiles",
      message: problem[1],
      details: { reason: problem[0] },
    });
  }
  return { profiles, default_profile_id: request.default_profile_id };
}
