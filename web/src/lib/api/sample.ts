// The sample client (#347): real, finished analyses served read-only from static files, with no
// server behind them. `scripts/export_sample.py` writes the set (index.json, one JSON per job and
// the media) in the contract's own shapes, and the app serves it under `SAMPLE_BASE`. Reads
// answer from it; anything that needs a server (a new analysis, a new render, deleting, channels)
// opens the "do this in the app" note and is refused with `SAMPLE_BLOCKED_CODE`. Asking again
// for a clip's automatic render returns the one in the set, as a server returns a finished render;
// an edited export "renders" for a couple of seconds (progress and all) and then hands back the
// clip as it was made, since there's nothing here to render an edit with.

import type { ApiClient } from "@/lib/api/client";
import { ApiRequestError } from "@/lib/api/errors";
import {
  channelFilter,
  channelKeyer,
  jobChannels,
  MAX_JOBS_PER_CHANNEL,
} from "@/lib/api/job-channels";
import type {
  AnalysisResult,
  CandidateMedia,
  ClipCaptions,
  ClipTimeline,
  ClipTimelineParams,
  CreateExportRequest,
  Export,
  Framing,
  Health,
  Job,
  JobChannelsResponse,
  JobListResponse,
  JobSummary,
  ListJobChannelsParams,
  ListJobsParams,
  ProfileSettings,
  StorageCleanupResult,
  StorageUsage,
  VodInfo,
} from "@/lib/api/types";
import { CAPTION_STYLES } from "@/lib/api/types";
import { registerPosterImage } from "@/lib/clip-poster";
import { DEFAULT_PROFILE_SETTINGS } from "@/lib/profiles";
import {
  openSampleNote,
  SAMPLE_BASE,
  SAMPLE_BLOCKED_CODE,
  SAMPLE_NOTES,
  type SampleAction,
} from "@/lib/sample-mode";

/** The sample set's latest format version (`scripts/export_sample.py`'s `SAMPLE_FORMAT`). */
export const SAMPLE_FORMAT = 2;

/** Curation metadata for one sample job (`scripts/export_sample.py`). */
export interface SampleCuration {
  top: number;
  hidden: number;
  hidden_for_language: number;
  hidden_unverified_captions?: number;
  tour_candidate_id: string | null;
}

/** One clip omitted when exporting the sample set. */
export interface SampleDropped {
  job_id: string;
  candidate_id: string;
  reason: string;
}

/** `index.json`: the jobs, newest first, plus optional curation metadata. */
export interface SampleIndex {
  format: number;
  generated_at: string;
  jobs: JobSummary[];
  curation?: Record<string, SampleCuration>;
  dropped?: SampleDropped[];
}

/** What the set holds for one clip. */
export interface SampleCandidate {
  media: CandidateMedia;
  framing: Framing;
  timeline: ClipTimeline;
  captions: ClipCaptions;
  export: Export;
  /** The finished clip's poster image (sets from v2 on); older sets grab a frame instead. */
  poster_url?: string | null;
}

/** `jobs/<job_id>.json`. */
export interface SampleJob {
  job: Job;
  result: AnalysisResult;
  curation?: SampleCuration;
  candidates: Record<string, SampleCandidate>;
}

/** Minimum caption lines for a clip the tour opens automatically (matches `export_sample.py`). */
const TOUR_MIN_LINES = 4;

/** How long an edited export "renders" in the sample before it's done. */
export const SAMPLE_RENDER_MS = 2500;

let rendersUnchanged = false;

/**
 * While on, an export with nothing changed "renders" like an edited one instead of coming back
 * at once: the tour's Export step turns it on so every path through the tour shows the render.
 */
export function setSampleRendersUnchanged(on: boolean): void {
  rendersUnchanged = on;
}

/**
 * The kept clips numbered 1..N in rank order: a clip left out of the sample (for language)
 * leaves no gap. The exporter numbers them so too; older sets kept the original ranks.
 */
function normalizeSampleResult(result: AnalysisResult): AnalysisResult {
  const ordered = [...result.candidates].sort((a, b) => a.rank - b.rank);
  const normalized = ordered.map((candidate, index) =>
    candidate.rank === index + 1
      ? candidate
      : { ...candidate, rank: index + 1 },
  );
  if (
    normalized.every(
      (candidate, index) => candidate === result.candidates[index],
    )
  ) {
    return result;
  }
  return { ...result, candidates: normalized };
}

/** Choose the tour clip for `doc`: explicit curation, else first clip with speech, else first. */
export function resolveTourCandidate(doc: SampleJob): {
  candidateId: string | null;
  rank: number | null;
} {
  const candidates = doc.result.candidates;
  const wanted = doc.curation?.tour_candidate_id ?? null;
  if (wanted) {
    const found = candidates.find((c) => c.candidate_id === wanted);
    if (found) return { candidateId: found.candidate_id, rank: found.rank };
  }
  const spoken = candidates.find((c) => {
    const caps = doc.candidates[c.candidate_id]?.captions;
    return caps?.status === "ready" && caps.lines.length >= TOUR_MIN_LINES;
  });
  const picked = spoken ?? candidates[0] ?? null;
  return {
    candidateId: picked?.candidate_id ?? null,
    rank: picked?.rank ?? null,
  };
}

/** Derive `SampleCuration` for one job from format-2 metadata or format-1 `dropped`. */
export function curationForJob(
  index: SampleIndex,
  jobId: string,
  doc?: SampleJob,
): SampleCuration {
  const explicit = doc?.curation ?? index.curation?.[jobId];
  if (explicit) return explicit;
  const dropped = (index.dropped ?? []).filter((d) => d.job_id === jobId);
  const kept =
    doc?.result.candidates.length ??
    index.jobs.find((j) => j.job_id === jobId)?.candidate_count ??
    0;
  const hiddenForLanguage = dropped.filter(
    (d) =>
      d.reason === "language" ||
      (index.format === 1 && d.reason === "captions"),
  ).length;
  const hiddenUnverified = dropped.filter(
    (d) => d.reason === "captions_unverified",
  ).length;
  return {
    top: kept + dropped.length,
    hidden: dropped.length,
    hidden_for_language: hiddenForLanguage,
    hidden_unverified_captions: hiddenUnverified,
    tour_candidate_id: doc ? resolveTourCandidate(doc).candidateId : null,
  };
}

/** Aggregate curation counts across every job in `index`. */
export function sampleSetCuration(index: SampleIndex): {
  totalHidden: number;
  totalHiddenForLanguage: number;
} {
  let totalHidden = 0;
  let totalHiddenForLanguage = 0;
  for (const summary of index.jobs) {
    const c = curationForJob(index, summary.job_id);
    totalHidden += c.hidden;
    totalHiddenForLanguage += c.hidden_for_language;
  }
  return { totalHidden, totalHiddenForLanguage };
}

/** The layouts the sample's editor offers, as a server that renders them all. */
const LAYOUTS = ["center_crop", "stacked", "fit", "screenshare"];

/** A URL in the set: relative to its folder, so it's served under `base`. */
export function sampleUrl(base: string, url: string | null): string | null {
  if (url === null || /^(?:[a-z]+:)?\/\//i.test(url) || url.startsWith("/")) {
    return url;
  }
  return `${base}/${url}`;
}

/** `summary` with its media URLs served under `base`. */
function resolveSummary(summary: JobSummary, base: string): JobSummary {
  return {
    ...summary,
    thumbnail_url: sampleUrl(base, summary.thumbnail_url),
    profile_image_url: sampleUrl(base, summary.profile_image_url ?? null),
    exports: summary.exports.map((render) => ({
      ...render,
      download_url: sampleUrl(base, render.download_url),
    })),
    highlights: (summary.highlights ?? []).map((render) => ({
      ...render,
      download_url: sampleUrl(base, render.download_url),
    })),
  };
}

/** `doc` with every media URL served under `base`. */
function resolveJob(doc: SampleJob, base: string): SampleJob {
  const candidates: Record<string, SampleCandidate> = {};
  for (const [id, entry] of Object.entries(doc.candidates)) {
    candidates[id] = {
      ...entry,
      media: {
        ...entry.media,
        preview: {
          ...entry.media.preview,
          url: sampleUrl(base, entry.media.preview.url),
        },
      },
      timeline: {
        ...entry.timeline,
        filmstrip: {
          ...entry.timeline.filmstrip,
          url: sampleUrl(base, entry.timeline.filmstrip.url),
        },
      },
      export: {
        ...entry.export,
        download_url: sampleUrl(base, entry.export.download_url),
      },
      poster_url: sampleUrl(base, entry.poster_url ?? null),
    };
  }
  return { ...doc, candidates };
}

function notFound(code: string, message: string): ApiRequestError {
  return new ApiRequestError(404, { code, message, details: null });
}

/**
 * Refuse a request that needs a server: open the note that says to download the app, and fail
 * with `SAMPLE_BLOCKED_CODE` so the screen can stay quiet about it.
 */
function blocked(action: SampleAction): never {
  openSampleNote(action);
  throw new ApiRequestError(403, {
    code: SAMPLE_BLOCKED_CODE,
    message: SAMPLE_NOTES[action].title,
    details: { action },
  });
}

/** Whether `a` and `b` are the same time to the export's tenth-of-a-second precision. */
function sameTime(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.05;
}

/** A caption options request with nothing set (absent, null or all fields null). */
function noCaptionOptions(value: CreateExportRequest["caption_options"]) {
  return (
    value == null ||
    Object.values(value).every((field) => field === null || field === undefined)
  );
}

/**
 * Whether `request` asks for exactly the render the set holds: the clip's automatic export, with
 * no edits. Only that one can be answered without rendering.
 */
export function matchesSampleExport(
  request: CreateExportRequest,
  saved: Export,
): boolean {
  return (
    request.candidate_id === saved.candidate_id &&
    request.job_id === saved.job_id &&
    request.layout === saved.layout &&
    request.captions === saved.captions &&
    (!request.captions ||
      (request.caption_style ?? "classic") ===
        (saved.caption_style ?? "classic")) &&
    sameTime(request.start_s, saved.start_s) &&
    sameTime(request.end_s, saved.end_s) &&
    request.crop == null &&
    request.facecam_crop == null &&
    (!request.captions ||
      (noCaptionOptions(request.caption_options) &&
        noCaptionOptions(saved.caption_options)))
  );
}

/** `timeline` cut to the span asked for (inside what the set holds). */
export function sliceTimeline(
  timeline: ClipTimeline,
  params?: ClipTimelineParams,
): ClipTimeline {
  const start = Math.max(timeline.start_s, params?.start_s ?? timeline.start_s);
  const end = Math.min(timeline.end_s, params?.end_s ?? timeline.end_s);
  if (!(end > start) || timeline.step_s <= 0) return timeline;
  if (start === timeline.start_s && end === timeline.end_s) return timeline;
  const from = Math.max(
    0,
    Math.round((start - timeline.start_s) / timeline.step_s),
  );
  const to = Math.max(
    from,
    Math.round((end - timeline.start_s) / timeline.step_s),
  );
  return {
    ...timeline,
    start_s: timeline.start_s + from * timeline.step_s,
    end_s: timeline.start_s + to * timeline.step_s,
    waveform: timeline.waveform?.slice(from, to) ?? null,
    chat: timeline.chat?.slice(from, to) ?? null,
  };
}

const PROFILES_KEY = "autoclipper.sample.profiles";

function storedProfiles(): ProfileSettings {
  try {
    const raw = window.localStorage.getItem(PROFILES_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const settings = parsed as Partial<ProfileSettings>;
        if (
          Array.isArray(settings.profiles) &&
          settings.profiles.length > 0 &&
          typeof settings.default_profile_id === "string"
        ) {
          return settings as ProfileSettings;
        }
      }
    }
  } catch {
    // No storage (a private window) or a bad value: the built-ins.
  }
  return structuredClone(DEFAULT_PROFILE_SETTINGS);
}

export interface SampleClientOptions {
  /** Where the set is served; `SAMPLE_BASE` by default. */
  base?: string;
  fetchImpl?: typeof fetch;
  /** The clock for edited exports' pretend renders (tests). */
  now?: () => number;
}

/** The read-only client over the sample set (see the module comment). */
export function createSampleClient(
  options: SampleClientOptions = {},
): ApiClient {
  const base = (options.base ?? SAMPLE_BASE).replace(/\/+$/, "");
  const fetchJson = async <T>(path: string): Promise<T> => {
    const doFetch = options.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${base}/${path}`);
    } catch {
      throw new ApiRequestError(503, {
        code: "sample_unavailable",
        message:
          "Couldn't load the sample. Check your connection and try again.",
        details: null,
      });
    }
    if (!response.ok) {
      throw new ApiRequestError(
        response.status === 404 ? 503 : response.status,
        {
          code: "sample_unavailable",
          message: "The sample analyses aren't available right now.",
          details: null,
        },
      );
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new ApiRequestError(503, {
        code: "sample_unavailable",
        message: "The sample analyses aren't available right now.",
        details: null,
      });
    }
  };

  let indexData: Promise<SampleIndex> | null = null;
  let index: Promise<JobSummary[]> | null = null;
  const jobs = new Map<string, Promise<SampleJob>>();
  let profiles: ProfileSettings | null = null;
  const now = options.now ?? (() => Date.now());
  /** Edited exports "rendering": when each started and the clip it ends as. */
  const pretendRenders = new Map<string, { started: number; saved: Export }>();
  let pretendCount = 0;

  /** A pretend render as it stands now: rendering with its progress, then done. */
  function pretendRender(exportId: string): Export | null {
    const pending = pretendRenders.get(exportId);
    if (!pending) return null;
    const fraction = Math.min(1, (now() - pending.started) / SAMPLE_RENDER_MS);
    const stamp = new Date(pending.started).toISOString();
    if (fraction >= 1) {
      const finished = new Date(
        pending.started + SAMPLE_RENDER_MS,
      ).toISOString();
      return {
        ...structuredClone(pending.saved),
        export_id: exportId,
        state: "done",
        progress: null,
        created_at: stamp,
        started_at: stamp,
        updated_at: finished,
        finished_at: finished,
      };
    }
    return {
      ...structuredClone(pending.saved),
      export_id: exportId,
      state: "running",
      progress: {
        stage: "render",
        stage_index: 1,
        stage_count: 1,
        stage_fraction: fraction,
        message: "Rendering the clip",
        overall_fraction: fraction,
        eta_s: Math.ceil(((1 - fraction) * SAMPLE_RENDER_MS) / 1000),
      },
      download_url: null,
      created_at: stamp,
      started_at: stamp,
      updated_at: new Date(now()).toISOString(),
      finished_at: null,
    };
  }

  function loadIndex(): Promise<SampleIndex> {
    indexData ??= fetchJson<SampleIndex>("index.json");
    indexData.catch(() => {
      indexData = null;
    });
    return indexData;
  }

  function summaries(): Promise<JobSummary[]> {
    index ??= loadIndex().then((data) =>
      data.jobs.map((summary) => resolveSummary(summary, base)),
    );
    // A failed load is tried again next time.
    index.catch(() => {
      index = null;
    });
    return index;
  }

  async function jobDoc(jobId: string): Promise<SampleJob> {
    const rawIndex = await loadIndex();
    const known = rawIndex.jobs.some((s) => s.job_id === jobId);
    if (!known) {
      throw notFound(
        "job_not_found",
        "This analysis isn't part of the sample.",
      );
    }
    let doc = jobs.get(jobId);
    if (!doc) {
      doc = fetchJson<SampleJob>(`jobs/${encodeURIComponent(jobId)}.json`).then(
        (data) => {
          const resolved = resolveJob(data, base);
          for (const entry of Object.values(resolved.candidates)) {
            if (entry.poster_url && entry.export.download_url) {
              registerPosterImage(entry.export.download_url, entry.poster_url);
            }
          }
          return {
            ...resolved,
            result: normalizeSampleResult(resolved.result),
          };
        },
      );
      jobs.set(jobId, doc);
      doc.catch(() => jobs.delete(jobId));
    }
    return doc;
  }

  async function candidate(
    jobId: string,
    candidateId: string,
  ): Promise<SampleCandidate> {
    const doc = await jobDoc(jobId);
    const entry = doc.candidates[candidateId];
    if (!entry) {
      throw notFound(
        "candidate_not_found",
        "This moment isn't part of the sample.",
      );
    }
    return entry;
  }

  /** A render of the set: looked up in the job its summary names. */
  async function findExport(exportId: string): Promise<Export | null> {
    const owner = (await summaries()).find((s) =>
      s.exports.some((render) => render.render_id === exportId),
    );
    if (!owner) return null;
    const doc = await jobDoc(owner.job_id);
    return (
      Object.values(doc.candidates).find(
        (entry) => entry.export.export_id === exportId,
      )?.export ?? null
    );
  }

  /** The sample's analyses matching the Library's `q`, `state` and `channel` filters. */
  async function matchingSummaries(
    params?: ListJobsParams,
  ): Promise<JobSummary[]> {
    const query = params?.q?.trim().toLowerCase() ?? "";
    const channel = params?.channel?.trim() ?? "";
    const all = await summaries();
    const inChannel = channel === "" ? null : channelFilter(all, channel);
    return all.filter(
      (s) =>
        (params?.state === undefined || s.state === params.state) &&
        (inChannel === null || inChannel(s)) &&
        (query === "" ||
          [
            s.title,
            s.broadcaster_display_name,
            s.broadcaster_login,
            s.video_id,
            s.job_id,
          ]
            .filter((field): field is string => typeof field === "string")
            .some((field) => field.toLowerCase().includes(query))),
    );
  }

  return {
    async getHealth(): Promise<Health> {
      return {
        status: "ok",
        schema_version: "1.2",
        job_runner: "pipeline",
        captions_available: true,
        caption_styles: [...CAPTION_STYLES],
        layouts: [...LAYOUTS],
        caption_options: true,
      };
    },
    async getPreflight() {
      return { status: "ok", checks: [] };
    },
    async getToolSetup() {
      return {
        state: "idle",
        items: [],
        error: null,
        started_at: null,
        updated_at: new Date().toISOString(),
        finished_at: null,
      };
    },
    async startToolSetup() {
      return blocked("settings");
    },
    async getSettings() {
      return { output_folder: null, last_copy: null };
    },
    async updateSettings() {
      return blocked("settings");
    },
    async getStorage(): Promise<StorageUsage> {
      return blocked("settings");
    },
    async cleanupStorage(): Promise<StorageCleanupResult> {
      return blocked("settings");
    },
    async saveTwitchKeys() {
      return blocked("settings");
    },
    async getAiHelper() {
      return {
        enabled: false,
        provider: "deepseek" as const,
        key_saved: false,
        providers: [],
      };
    },
    async updateAiHelper() {
      return blocked("settings");
    },
    async checkAiKey() {
      return blocked("settings");
    },
    async getProfiles() {
      profiles ??= storedProfiles();
      return structuredClone(profiles);
    },
    async updateProfiles(request) {
      // Profiles stay in this browser, so Settings can be tried; nothing is sent anywhere.
      profiles = structuredClone(request);
      try {
        window.localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
      } catch {
        // Kept for this visit only.
      }
      return structuredClone(profiles);
    },
    async getChannelVods() {
      return blocked("channels");
    },
    async lookupVod(vod): Promise<VodInfo> {
      const summary = (await summaries()).find(
        (s) => s.video_id === vod.trim(),
      );
      if (!summary) return blocked("analyze");
      return {
        video_id: summary.video_id,
        title: summary.title ?? "",
        broadcaster_id: summary.broadcaster_id ?? "",
        broadcaster_login: summary.broadcaster_login ?? "",
        broadcaster_display_name: summary.broadcaster_display_name ?? "",
        profile_image_url: summary.profile_image_url ?? null,
        created_at: summary.created_at,
        duration_s: summary.duration_s ?? 0,
        thumbnail_url: summary.thumbnail_url,
        existing_job_id: summary.job_id,
        existing_job_finished_at: summary.finished_at,
        active_job_id: null,
      };
    },
    async listJobs(params?: ListJobsParams): Promise<JobListResponse> {
      const limit = params?.limit ?? 20;
      const offset = params?.before
        ? Number(params.before) || 0
        : (params?.offset ?? 0);
      const matching = await matchingSummaries(params);
      const items = matching.slice(offset, offset + limit);
      const hasMore = offset + items.length < matching.length;
      return {
        items: structuredClone(items),
        total: matching.length,
        limit,
        offset: params?.before ? 0 : offset,
        has_more: hasMore,
        next_cursor: hasMore ? String(offset + items.length) : null,
      };
    },
    async getJobCounts() {
      // All sample analyses are already finished.
      return { running: 0, queued: 0 };
    },

    async listJobChannels(
      params?: ListJobChannelsParams,
    ): Promise<JobChannelsResponse> {
      const rows = await matchingSummaries({
        q: params?.q,
        state: params?.state,
      });
      return structuredClone(
        jobChannels(
          rows,
          Math.min(MAX_JOBS_PER_CHANNEL, params?.jobs_per_channel ?? 0),
          channelKeyer(await summaries()),
        ),
      );
    },
    async getJobStatuses(jobIds) {
      const all = await summaries();
      return structuredClone(all.filter((s) => jobIds.includes(s.job_id)));
    },
    async uploadVideo() {
      return blocked("analyze");
    },
    async createJob() {
      return blocked("analyze");
    },
    async reanalyzeJob() {
      return blocked("reanalyze");
    },
    async getJob(jobId) {
      return structuredClone((await jobDoc(jobId)).job);
    },
    async deleteJob() {
      return blocked("delete");
    },
    async getResult(jobId) {
      return structuredClone((await jobDoc(jobId)).result);
    },
    async getCandidateMedia(jobId, candidateId) {
      return structuredClone((await candidate(jobId, candidateId)).media);
    },
    async getFraming(jobId, candidateId) {
      return structuredClone((await candidate(jobId, candidateId)).framing);
    },
    async getClipTimeline(jobId, candidateId, params) {
      const { timeline } = await candidate(jobId, candidateId);
      return structuredClone(sliceTimeline(timeline, params));
    },
    async getClipCaptions(jobId, candidateId): Promise<ClipCaptions> {
      const { captions } = await candidate(jobId, candidateId);
      // A clip whose render has no spoken words: the editor shows its sample line instead, so
      // the caption looks still have something to show on.
      if (captions.status === "ready" && captions.lines.length === 0) {
        return {
          status: "none",
          export_id: null,
          start_s: null,
          end_s: null,
          lines: [],
        };
      }
      return structuredClone(captions);
    },
    async createExport(request) {
      const doc = await jobDoc(request.job_id);
      const saved = doc.candidates[request.candidate_id]?.export;
      if (!saved) return blocked("export");
      if (matchesSampleExport(request, saved) && !rendersUnchanged) {
        return { export: structuredClone(saved), created: false };
      }
      // An edit (or the tour's Export step): "render" it for a moment, then hand back the clip
      // as it was made.
      pretendCount += 1;
      const exportId = `${saved.export_id}-edit-${pretendCount}`;
      pretendRenders.set(exportId, { started: now(), saved });
      return { export: pretendRender(exportId)!, created: true };
    },
    async getExport(exportId) {
      const pretend = pretendRender(exportId);
      if (pretend) return pretend;
      // An edited export remembered from an earlier visit: the clip it ended as.
      const edited = /^(.+)-edit-\d+$/.exec(exportId);
      const found = await findExport(edited ? edited[1] : exportId);
      if (found && edited)
        return { ...structuredClone(found), export_id: exportId };
      if (!found) {
        throw notFound(
          "export_not_found",
          "This clip isn't part of the sample.",
        );
      }
      return structuredClone(found);
    },
    async getArchiveStatus() {
      return blocked("download-all");
    },
    async createHighlights() {
      return blocked("highlights");
    },
    async getHighlights() {
      throw notFound(
        "highlights_not_found",
        "The sample has no highlights video.",
      );
    },
    resolveUrl(url) {
      return url;
    },
  };
}

export interface SampleCurationInfo {
  job: SampleCuration | null;
  tourCandidateId: string | null;
  tourRank: number | null;
  totalHidden: number;
  totalHiddenForLanguage: number;
}

const metaIndexCache = new Map<string, Promise<SampleIndex>>();
const metaJobCache = new Map<string, Promise<SampleJob>>();

/** Clear cached sample metadata (for tests). */
export function resetSampleMetaCache(): void {
  metaIndexCache.clear();
  metaJobCache.clear();
}

/**
 * Load curation counts and the guided tour's clip for the sample set (or one job in it).
 * Works with both format 1 (`dropped` array) and format 2 (explicit `curation`).
 */
export async function loadSampleCuration(
  jobId?: string,
  options: SampleClientOptions = {},
): Promise<SampleCurationInfo> {
  const base = (options.base ?? SAMPLE_BASE).replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  const useCache = options.fetchImpl === undefined;

  const getIndex = (): Promise<SampleIndex> => {
    const load = () =>
      doFetch(`${base}/index.json`).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<SampleIndex>;
      });
    if (!useCache) return load();
    let cached = metaIndexCache.get(base);
    if (!cached) {
      cached = load();
      metaIndexCache.set(base, cached);
      cached.catch(() => metaIndexCache.delete(base));
    }
    return cached;
  };

  const getJob = (id: string): Promise<SampleJob> => {
    const load = () =>
      doFetch(`${base}/jobs/${encodeURIComponent(id)}.json`).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<SampleJob>;
      });
    if (!useCache) return load();
    const key = `${base}:${id}`;
    let cached = metaJobCache.get(key);
    if (!cached) {
      cached = load();
      metaJobCache.set(key, cached);
      cached.catch(() => metaJobCache.delete(key));
    }
    return cached;
  };

  const index = await getIndex();
  const totals = sampleSetCuration(index);
  if (!jobId) {
    return {
      job: null,
      tourCandidateId: null,
      tourRank: null,
      ...totals,
    };
  }
  const rawDoc = await getJob(jobId);
  const doc: SampleJob = {
    ...rawDoc,
    result: normalizeSampleResult(rawDoc.result),
  };
  const job = curationForJob(index, jobId, doc);
  const tour = resolveTourCandidate({ ...doc, curation: job });
  return {
    job: { ...job, tour_candidate_id: tour.candidateId },
    tourCandidateId: tour.candidateId,
    tourRank: tour.rank,
    ...totals,
  };
}
