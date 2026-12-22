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
  isDesktopConfigMissing,
  isMockMode,
  isSampleMode,
  resolveApiOrigin,
  usesDesktopSession,
  type ApiClientConfig,
  type ApiMode,
  type RuntimeApiConfig,
} from "@/lib/api/mode";
import { TOP_CLIPS } from "@/lib/top-clips";
import type {
  AnalysisResult,
  ArchiveKind,
  AiHelperSettings,
  AiKeyCheck,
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
  FramingParams,
  Health,
  HighlightsVideo,
  Job,
  JobCounts,
  JobChannelsResponse,
  JobListResponse,
  JobSummary,
  ListJobChannelsParams,
  ListJobsParams,
  PreflightReport,
  ProfileSettings,
  SaveTwitchKeysRequest,
  StorageCleanupRequest,
  StorageCleanupResult,
  StorageUsage,
  ToolSetupRequest,
  ToolSetupStatus,
  UpdateProfilesRequest,
  UploadVideoOptions,
  VideoUpload,
  CheckAiKeyRequest,
  UpdateAiHelperRequest,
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
  /** `GET /storage`: disk use by group, per-VOD source media and free space (§ 9.13). */
  getStorage(): Promise<StorageUsage>;
  /**
   * `POST /storage/cleanup`: remove one safe group or one VOD's downloaded media (§ 9.13;
   * 409 `storage_in_use` while work uses it).
   */
  cleanupStorage(request: StorageCleanupRequest): Promise<StorageCleanupResult>;
  /**
   * `PUT /settings/twitch`: check the Twitch keys with Twitch and save them, then return fresh
   * setup checks (§ 9.12; 422 `twitch_keys_rejected`, 502 `upstream_unavailable`).
   */
  saveTwitchKeys(request: SaveTwitchKeysRequest): Promise<PreflightReport>;
  /** `GET /ai-helper`: the optional AI helper's settings, never the key (§ 9.11). */
  getAiHelper(): Promise<AiHelperSettings>;
  /** `PUT /ai-helper`: turn it on or off and set, keep or remove the key (§ 9.11). */
  updateAiHelper(request: UpdateAiHelperRequest): Promise<AiHelperSettings>;
  /** `POST /ai-helper/test`: whether the provider accepts the key; saves nothing (§ 9.11). */
  checkAiKey(request: CheckAiKeyRequest): Promise<AiKeyCheck>;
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
  /** `GET /jobs/active-counts`: count queued and running analyses (§ 3.7). */
  getJobCounts(): Promise<JobCounts>;
  /** `GET /jobs/channels`: the Library's channels with their counts (§ 3.7a, #283). */
  listJobChannels(params?: ListJobChannelsParams): Promise<JobChannelsResponse>;
  /** `POST /jobs/status`: look up the current summaries of specific jobs (§ 3.7). */
  getJobStatuses(jobIds: string[]): Promise<JobSummary[]>;
  /** `POST /uploads`: stream an already-downloaded VOD video file to the server (§ 3.1a). */
  uploadVideo(file: File, options?: UploadVideoOptions): Promise<VideoUpload>;
  /** `POST /jobs`: `created` is false when an existing job for the same input came back. */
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
  /**
   * `GET /jobs/{job_id}/candidates/{candidate_id}/framing`: how an export of the clip, trimmed to
   * `params`, is framed (§ 6.7).
   */
  getFraming(
    jobId: string,
    candidateId: string,
    params?: FramingParams,
  ): Promise<Framing>;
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

export {
  apiMode,
  isDesktopConfigMissing,
  isMockMode,
  isSampleMode,
  resolveApiOrigin,
  type ApiClientConfig,
  type ApiMode,
  type RuntimeApiConfig,
};

export const DESKTOP_CONFIG_MISSING_MESSAGE =
  "AutoClipper couldn't load its local server settings. Close AutoClipper and open it again.";

/**
 * Build the HTTP client, the desktop config error client (#70), the in-browser mock client or the
 * sample client from configuration.
 */
export function createApiClient(
  config?: ApiClientConfig,
  fetchImpl?: typeof fetch,
): ApiClient {
  const origin = resolveApiOrigin(config);
  if (origin !== null) {
    return createHttpClient(
      origin,
      fetchImpl,
      undefined,
      usesDesktopSession(config),
    );
  }
  if (isDesktopConfigMissing(config)) return createDesktopConfigErrorClient();
  return apiMode(config) === "sample"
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
