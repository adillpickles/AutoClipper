// The one typed client for the backend API (docs/architecture/api-contract.md). Components call
// it, never `fetch`; failures are `ApiRequestError`s (`@/lib/api/errors`). Set
// `NEXT_PUBLIC_API_ORIGIN` (e.g. `http://127.0.0.1:8000`) to talk to `autoclipper serve`; leave
// it unset (or set `NEXT_PUBLIC_API_MODE=mock`) to stay in browser mock mode (#33), or set
// `NEXT_PUBLIC_API_MODE=sample` to serve the read-only sample analyses (#347).

import { ApiRequestError } from "@/lib/api/errors";
import { withJobEvents } from "@/lib/api/events";
import { createHttpClient } from "@/lib/api/http";
import {
  apiMode,
  isSampleMode,
  type ApiMode,
} from "@/lib/api/mode";
import { TOP_CLIPS } from "@/lib/top-clips";
import type {
  AnalysisResult,
  ArchiveKind,
  AppSettings,
  CandidateMedia,
  ChannelVodsResponse,
  ClipCaptions,
  ClipTimeline,
  ClipTimelineParams,
  CreateExportRequest,
  CreateHighlightsRequest,
  CreateJobRequest,
  DeleteJobResponse,
  Export,
  ArchiveStatus,
  Framing,
  Health,
  HighlightsVideo,
  Job,
  JobListResponse,
  JobSummary,
  ListJobsParams,
  PreflightReport,
  ProfileSettings,
  ToolSetupRequest,
  ToolSetupStatus,
  UpdateProfilesRequest,
  UploadVideoOptions,
  VideoUpload,
  UpdateSettingsRequest,
  VodInfo,
} from "@/lib/api/types";

export interface ApiClient {
  /** `GET /health`: liveness and whether the backend runs mock or pipeline jobs (§ 9.5). */
  getHealth(): Promise<Health>;
  /** `GET /preflight`: local setup readiness checks (§ 9.6). */
  getPreflight(): Promise<PreflightReport>;
  /** `GET /tools/setup`: managed tool setup status and progress (§ 9.8). */
  getToolSetup(): Promise<ToolSetupStatus>;
  /** `POST /tools/setup`: start downloading missing managed tools (§ 9.8). */
  startToolSetup(
    request?: ToolSetupRequest,
  ): Promise<{ setup: ToolSetupStatus; started: boolean }>;
  /** `GET /settings`: the output folder and the latest copy into it (§ 9.9). */
  getSettings(): Promise<AppSettings>;
  /** `PUT /settings`: set or clear the output folder (422 `invalid_output_folder`). */
  updateSettings(request: UpdateSettingsRequest): Promise<AppSettings>;
  /** `GET /profiles`: the saved job option profiles, or the built-ins (§ 9.10). */
  getProfiles(): Promise<ProfileSettings>;
  /** `PUT /profiles`: replace the profiles (422 `invalid_profiles` names the broken rule). */
  updateProfiles(request: UpdateProfilesRequest): Promise<ProfileSettings>;
  /** `GET /channels/vods`: resolve a channel URL or login and list recent archive VODs (§ 9.7). */
  getChannelVods(channel: string, limit?: number): Promise<ChannelVodsResponse>;
  /** `GET /vods/lookup`: a VOD's title, channel, length and earlier analysis (§ 3.10). */
  lookupVod(vod: string): Promise<VodInfo>;
  /** `GET /jobs`: list persisted analysis jobs newest first (§ 3.7). */
  listJobs(params?: ListJobsParams): Promise<JobListResponse>;
  /** `POST /jobs/status`: look up the current summaries of specific jobs (§ 3.7). */
  getJobStatuses(jobIds: string[]): Promise<JobSummary[]>;
  /** `POST /uploads`: stream an already-downloaded VOD video file to the server (§ 3.1a). */
  uploadVideo(file: File, options?: UploadVideoOptions): Promise<VideoUpload>;
  /** `POST /jobs`: `created` is false when a queued or running job for the same input came back. */
  createJob(request: CreateJobRequest): Promise<{ job: Job; created: boolean }>;
  /**
   * `POST /jobs/{job_id}/reanalyze`: analyze the job's VOD and video source again (§ 3.9, #187).
   * `created` is false when an analysis of that source was already queued or running.
   */
  reanalyzeJob(jobId: string): Promise<{ job: Job; created: boolean }>;
  /** `GET /jobs/{job_id}`. */
  getJob(jobId: string): Promise<Job>;
  /** `DELETE /jobs/{job_id}`: remove a finished job and optionally delete rendered MP4s (§ 3.8). */
  deleteJob(
    jobId: string,
    options?: { deleteExports?: boolean },
  ): Promise<DeleteJobResponse>;
  /** `GET /jobs/{job_id}/result` (409 `job_not_done` before it's done). */
  getResult(jobId: string): Promise<AnalysisResult>;
  /** `GET /jobs/{job_id}/candidates/{candidate_id}/media`. */
  getCandidateMedia(
    jobId: string,
    candidateId: string,
  ): Promise<CandidateMedia>;
  /** `GET /jobs/{job_id}/candidates/{candidate_id}/framing`: the facecam box (§ 6.7). */
  getFraming(jobId: string, candidateId: string): Promise<Framing>;
  /**
   * `GET /jobs/{job_id}/candidates/{candidate_id}/timeline`: waveform, chat and filmstrip
   * (§ 6.8). Without a span, the candidate plus 30 s on each side.
   */
  getClipTimeline(
    jobId: string,
    candidateId: string,
    params?: ClipTimelineParams,
  ): Promise<ClipTimeline>;
  /**
   * `GET /jobs/{job_id}/candidates/{candidate_id}/captions`: the words burned into the
   * candidate's newest finished captioned export, in VOD time (§ 6.9).
   */
  getClipCaptions(jobId: string, candidateId: string): Promise<ClipCaptions>;
  /** `POST /exports`. */
  createExport(
    request: CreateExportRequest,
  ): Promise<{ export: Export; created: boolean }>;
  /** `GET /exports/{export_id}`. */
  getExport(exportId: string): Promise<Export>;
  /** Get availability and omissions before starting a native ZIP download. */
  getArchiveStatus(jobId: string, kind: ArchiveKind): Promise<ArchiveStatus>;
  /** `POST /highlights`: `created` is false when a queued or running video for the same
   * request came back. */
  createHighlights(
    request: CreateHighlightsRequest,
  ): Promise<{ highlights: HighlightsVideo; created: boolean }>;
  /** `GET /highlights/{highlights_id}`. */
  getHighlights(highlightsId: string): Promise<HighlightsVideo>;
  /** Resolve a root-relative URL from a response against the API origin (§ 1). */
  resolveUrl(url: string): string;
}

/** How often to poll status endpoints while work is queued or running (§ 9.1). */
export const POLL_INTERVAL_MS = 2000;

export { apiMode, isSampleMode, type ApiMode };

export interface ApiClientConfig {
  origin?: string;
  mode?: string;
  desktop?: boolean;
}

export interface RuntimeApiConfig {
  apiOrigin?: string;
  apiMode?: string;
}

export const DESKTOP_CONFIG_MISSING_MESSAGE =
  "AutoClipper couldn't load its local server settings. Close AutoClipper and open it again.";

declare global {
  interface Window {
    __AUTOCLIPPER_RUNTIME_CONFIG__?: RuntimeApiConfig;
  }
}

function runtimeConfig(): RuntimeApiConfig | undefined {
  if (typeof window === "undefined") return undefined;
  return window.__AUTOCLIPPER_RUNTIME_CONFIG__;
}

type ResolvedTarget =
  | { mode: "http"; origin: string }
  | { mode: "mock" | "sample" }
  | { mode: "desktop-error" };

function resolveClientTarget(config?: ApiClientConfig): ResolvedTarget {
  const runtime = runtimeConfig();
  const mode = (
    config?.mode ??
    runtime?.apiMode ??
    process.env.NEXT_PUBLIC_API_MODE ??
    ""
  )
    .trim()
    .toLowerCase();
  if (mode === "mock" || mode === "sample") return { mode };
  const origin = (
    config?.origin ??
    runtime?.apiOrigin ??
    process.env.NEXT_PUBLIC_API_ORIGIN ??
    ""
  ).trim();
  if (origin.length > 0) return { mode: "http", origin };
  const desktop =
    config?.desktop ?? process.env.NEXT_PUBLIC_DESKTOP_APP === "1";
  if (desktop || mode === "http") return { mode: "desktop-error" };
  return { mode: "mock" };
}

/** Resolve the configured API origin, or `null` when HTTP isn't configured. */
export function resolveApiOrigin(config?: ApiClientConfig): string | null {
  const target = resolveClientTarget(config);
  return target.mode === "http" ? target.origin : null;
}

/** Whether a packaged desktop build is missing its runtime backend configuration (#70). */
export function isDesktopConfigMissing(config?: ApiClientConfig): boolean {
  return resolveClientTarget(config).mode === "desktop-error";
}

/**
 * Whether the browser answers the app's requests itself, with no server behind it: the mock
 * (`mock`) or the read-only sample analyses (`sample`, #347; `isSampleMode` tells them apart).
 */
export function isMockMode(config?: ApiClientConfig): boolean {
  const { mode } = resolveClientTarget(config);
  return mode === "mock" || mode === "sample";
}

/** Build either the HTTP client, the desktop config error client, or the in-browser mock client. */
export function createApiClient(
  config?: ApiClientConfig,
  fetchImpl?: typeof fetch,
): ApiClient {
  const target = resolveClientTarget(config);
  if (target.mode === "http") return createHttpClient(target.origin, fetchImpl);
  if (target.mode === "desktop-error") return createDesktopConfigErrorClient();
  return target.mode === "sample"
    ? createLazyClient(() =>
        import("@/lib/api/sample").then((m) => m.createSampleClient()),
      )
    : createLazyMockClient();
}

function createDesktopConfigErrorClient(): ApiClient {
  return new Proxy({} as ApiClient, {
    get(_target, key) {
      if (key === "resolveUrl") return (url: string) => url;
      if (typeof key !== "string" || key === "then") return undefined;
      return () =>
        Promise.reject(
          new ApiRequestError(0, {
            code: "desktop_config_missing",
            message: DESKTOP_CONFIG_MISSING_MESSAGE,
            details: null,
          }),
        );
    },
  });
}

/**
 * The in-browser mock client, loaded in its own chunk on first use (#241): it and its fixtures
 * would otherwise ship on every page of a build that talks to a real backend.
 */
function createLazyMockClient(): ApiClient {
  // Finished jobs render their top clips (and highlights video) by themselves, as on a server.
  return createLazyClient(() =>
    import("@/lib/api/mock").then((m) =>
      m.createMockClient(undefined, undefined, { autoExportTop: TOP_CLIPS }),
    ),
  );
}

/**
 * A client loaded in its own chunk on first use. Every method except `resolveUrl` returns a
 * promise, so each one waits for the module and then calls it.
 */
function createLazyClient(load: () => Promise<ApiClient>): ApiClient {
  const loaded = load();
  // Don't let a failed chunk load surface as an unhandled rejection; calls still reject.
  loaded.catch(() => {});
  return new Proxy({} as ApiClient, {
    get(_target, key) {
      if (key === "resolveUrl") return (url: string) => url;
      if (typeof key !== "string" || key === "then") return undefined;
      return (...args: unknown[]) =>
        loaded.then((client) => {
          const method = client[key as keyof ApiClient] as (
            ...a: unknown[]
          ) => unknown;
          return method.apply(client, args);
        });
    },
  });
}

let client: ApiClient | null = null;

/**
 * The app's API client: HTTP when `NEXT_PUBLIC_API_ORIGIN` is set, mock otherwise (#33).
 * Creating, re-analyzing or deleting a job fires `JOBS_CHANGED_EVENT` (`@/lib/api/events`).
 */
export function getApiClient(): ApiClient {
  client ??= withJobEvents(createApiClient());
  return client;
}

/** Clear the cached client instance (for tests). */
export function resetApiClient(): void {
  client = null;
}

export {
  ApiRequestError,
  requestErrorMessage,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/errors";
