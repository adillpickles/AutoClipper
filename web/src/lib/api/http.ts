// HTTP implementation of `ApiClient`, talking to `autoclipper serve` (docs/architecture/api-contract.md).
// Every endpoint lives under `/api/v1`, non-2xx responses carry the contract's `ErrorResponse`
// envelope (§ 8), and returned file URLs are resolved against the configured API origin (§ 1, § 9.4).

import type { ApiClient } from "@/lib/api/client";
import { ApiRequestError } from "@/lib/api/errors";
import type {
  AiHelperSettings,
  AiKeyCheck,
  AppSettings,
  AnalysisResult,
  CandidateMedia,
  ChannelVodsResponse,
  ClipCaptions,
  ClipTimeline,
  ClipTimelineParams,
  CreateExportRequest,
  CreateHighlightsRequest,
  CreateJobRequest,
  DeleteJobResponse,
  ErrorResponse,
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

const API_PREFIX = "/api/v1";

function isVideoUpload(body: unknown): body is VideoUpload {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as Partial<VideoUpload>).upload_id === "string"
  );
}

function isErrorResponse(body: unknown): body is ErrorResponse {
  if (typeof body !== "object" || body === null || !("error" in body)) {
    return false;
  }
  const error = (body as { error: unknown }).error;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  );
}

/** Normalize an API origin string (scheme, host and optional port, no trailing slash). */
export function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  const parsed = new URL(trimmed);
  return parsed.origin;
}

export function createHttpClient(
  origin: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  xhrFactory: () => XMLHttpRequest = () => new XMLHttpRequest(),
  desktopSession = false,
): ApiClient {
  const baseOrigin = normalizeOrigin(origin);

  async function request<T>(
    path: string,
    init?: RequestInit,
  ): Promise<{ status: number; data: T }> {
    const url = new URL(`${API_PREFIX}${path}`, baseOrigin).toString();
    const headers = new Headers(init?.headers);
    if (init?.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const response = await fetchImpl(url, {
      ...init,
      headers,
      cache: "no-store",
      ...(desktopSession ? { credentials: "include" } : {}),
    });

    if (!response.ok) {
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        // Plain-text or empty error body (e.g. proxy error): fall back to a generic contract error.
      }
      if (isErrorResponse(parsed)) {
        throw new ApiRequestError(response.status, {
          code: parsed.error.code,
          message: parsed.error.message,
          details: parsed.error.details ?? null,
        });
      }
      throw new ApiRequestError(response.status, {
        code: "internal_error",
        message: `Server returned HTTP ${response.status}.`,
        details: null,
      });
    }

    const data = (await response.json()) as T;
    return { status: response.status, data };
  }

  // The health request in flight. A page asks up to three times as it opens, and right after a
  // start each would hold one of the browser's few connections until the server has checked its
  // captions. Nothing is kept once it's answered: the next call asks again.
  let health: Promise<Health> | null = null;

  return {
    getHealth(): Promise<Health> {
      health ??= request<Health>("/health")
        .then(({ data }) => data)
        .finally(() => {
          health = null;
        });
      return health;
    },

    async getPreflight(): Promise<PreflightReport> {
      const { data } = await request<PreflightReport>("/preflight");
      return data;
    },

    async getToolSetup(): Promise<ToolSetupStatus> {
      const { data } = await request<ToolSetupStatus>("/tools/setup");
      return data;
    },

    async startToolSetup(
      body?: ToolSetupRequest,
    ): Promise<{ setup: ToolSetupStatus; started: boolean }> {
      const init: RequestInit =
        body !== undefined
          ? { method: "POST", body: JSON.stringify(body) }
          : { method: "POST" };
      const { status, data } = await request<ToolSetupStatus>(
        "/tools/setup",
        init,
      );
      return { setup: data, started: status === 202 };
    },

    async getSettings(): Promise<AppSettings> {
      return (await request<AppSettings>("/settings")).data;
    },

    async updateSettings(body: UpdateSettingsRequest): Promise<AppSettings> {
      const init: RequestInit = { method: "PUT", body: JSON.stringify(body) };
      return (await request<AppSettings>("/settings", init)).data;
    },

    async getStorage(): Promise<StorageUsage> {
      return (await request<StorageUsage>("/storage")).data;
    },

    async cleanupStorage(
      body: StorageCleanupRequest,
    ): Promise<StorageCleanupResult> {
      const init: RequestInit = { method: "POST", body: JSON.stringify(body) };
      return (await request<StorageCleanupResult>("/storage/cleanup", init))
        .data;
    },

    async saveTwitchKeys(
      body: SaveTwitchKeysRequest,
    ): Promise<PreflightReport> {
      const init: RequestInit = { method: "PUT", body: JSON.stringify(body) };
      return (await request<PreflightReport>("/settings/twitch", init)).data;
    },

    async getAiHelper(): Promise<AiHelperSettings> {
      return (await request<AiHelperSettings>("/ai-helper")).data;
    },

    async updateAiHelper(
      body: UpdateAiHelperRequest,
    ): Promise<AiHelperSettings> {
      const init: RequestInit = { method: "PUT", body: JSON.stringify(body) };
      return (await request<AiHelperSettings>("/ai-helper", init)).data;
    },

    async checkAiKey(body: CheckAiKeyRequest): Promise<AiKeyCheck> {
      const init: RequestInit = { method: "POST", body: JSON.stringify(body) };
      return (await request<AiKeyCheck>("/ai-helper/test", init)).data;
    },

    async getProfiles(): Promise<ProfileSettings> {
      return (await request<ProfileSettings>("/profiles")).data;
    },

    async updateProfiles(
      body: UpdateProfilesRequest,
    ): Promise<ProfileSettings> {
      // `keepalive` lets a save sent as the page unloads (settings saves on `pagehide`) reach
      // the server instead of being cancelled. The list is a few KB, under keepalive's 64 KB cap.
      const init: RequestInit = {
        method: "PUT",
        body: JSON.stringify(body),
        keepalive: true,
      };
      return (await request<ProfileSettings>("/profiles", init)).data;
    },

    async lookupVod(vod: string): Promise<VodInfo> {
      const params = new URLSearchParams({ vod });
      return (await request<VodInfo>(`/vods/lookup?${params.toString()}`)).data;
    },

    async getChannelVods(
      channel: string,
      limit?: number,
    ): Promise<ChannelVodsResponse> {
      const params = new URLSearchParams({ channel });
      if (limit !== undefined) {
        params.set("limit", String(limit));
      }
      const { data } = await request<ChannelVodsResponse>(
        `/channels/vods?${params.toString()}`,
      );
      return data;
    },
    async listJobs(params?: ListJobsParams): Promise<JobListResponse> {
      const query = new URLSearchParams();
      if (params?.limit !== undefined) {
        query.set("limit", String(params.limit));
      }
      if (params?.offset !== undefined) {
        query.set("offset", String(params.offset));
      }
      if (params?.before !== undefined) {
        query.set("before", params.before);
      }
      if (params?.q !== undefined && params.q.trim() !== "") {
        query.set("q", params.q.trim());
      }
      if (params?.state !== undefined) {
        query.set("state", params.state);
      }
      if (params?.channel !== undefined && params.channel.trim() !== "") {
        query.set("channel", params.channel.trim());
      }
      const qs = query.toString();
      const { data } = await request<JobListResponse>(
        qs ? `/jobs?${qs}` : "/jobs",
      );
      return data;
    },

    async getJobCounts() {
      return (await request<JobCounts>("/jobs/active-counts")).data;
    },

    async listJobChannels(
      params?: ListJobChannelsParams,
    ): Promise<JobChannelsResponse> {
      const query = new URLSearchParams();
      if (params?.q !== undefined && params.q.trim() !== "") {
        query.set("q", params.q.trim());
      }
      if (params?.state !== undefined) {
        query.set("state", params.state);
      }
      if (params?.jobs_per_channel !== undefined) {
        query.set("jobs_per_channel", String(params.jobs_per_channel));
      }
      const qs = query.toString();
      const { data } = await request<JobChannelsResponse>(
        qs ? `/jobs/channels?${qs}` : "/jobs/channels",
      );
      return data;
    },

    async getJobStatuses(jobIds) {
      const { data } = await request<JobSummary[]>("/jobs/status", {
        method: "POST",
        body: JSON.stringify({ job_ids: jobIds }),
      });
      return data;
    },

    async uploadVideo(
      file: File,
      options?: UploadVideoOptions,
    ): Promise<VideoUpload> {
      if (options?.signal?.aborted) {
        throw new DOMException("Upload cancelled.", "AbortError");
      }
      const url = new URL(
        `${API_PREFIX}/uploads?filename=${encodeURIComponent(file.name)}`,
        baseOrigin,
      ).toString();
      const totalHint = file.size > 0 ? file.size : null;
      options?.onProgress?.({
        loaded: 0,
        total: totalHint,
        fraction: totalHint !== null ? 0 : null,
      });

      return new Promise<VideoUpload>((resolve, reject) => {
        const xhr = xhrFactory();
        let settled = false;

        const cleanup = () => {
          options?.signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          xhr.abort();
        };

        options?.signal?.addEventListener("abort", onAbort, { once: true });

        xhr.open("POST", url, true);
        if (desktopSession) xhr.withCredentials = true;
        xhr.setRequestHeader("Content-Type", "application/octet-stream");

        if (xhr.upload) {
          xhr.upload.onprogress = (event) => {
            const total = event.lengthComputable ? event.total : totalHint;
            const fraction =
              total !== null && total > 0
                ? Math.min(1, event.loaded / total)
                : null;
            options?.onProgress?.({
              loaded: event.loaded,
              total,
              fraction,
            });
          };
        }

        xhr.onload = () => {
          if (settled) return;
          settled = true;
          cleanup();
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(xhr.responseText);
          } catch {
            // Non-JSON error body handled below.
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            if (isVideoUpload(parsed)) {
              resolve(parsed);
              return;
            }
            // Without the upload's ID the file can't be analyzed, so it isn't a finished upload.
            reject(
              new ApiRequestError(xhr.status, {
                code: "internal_error",
                message: "The upload didn't finish properly. Try again.",
                details: null,
              }),
            );
            return;
          }
          if (isErrorResponse(parsed)) {
            reject(
              new ApiRequestError(xhr.status, {
                code: parsed.error.code,
                message: parsed.error.message,
                details: parsed.error.details ?? null,
              }),
            );
            return;
          }
          reject(
            new ApiRequestError(xhr.status || 500, {
              code: "internal_error",
              message: `Server returned HTTP ${xhr.status || 500}.`,
              details: null,
            }),
          );
        };

        xhr.onerror = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new TypeError("Network error during upload."));
        };

        xhr.onabort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new DOMException("Upload cancelled.", "AbortError"));
        };

        xhr.send(file);
      });
    },
    async createJob(
      body: CreateJobRequest,
    ): Promise<{ job: Job; created: boolean }> {
      const { status, data } = await request<Job>("/jobs", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { job: data, created: status === 201 };
    },

    async reanalyzeJob(jobId: string): Promise<{ job: Job; created: boolean }> {
      const { status, data } = await request<Job>(
        `/jobs/${encodeURIComponent(jobId)}/reanalyze`,
        { method: "POST" },
      );
      return { job: data, created: status === 201 };
    },

    async getJob(jobId: string): Promise<Job> {
      const { data } = await request<Job>(`/jobs/${encodeURIComponent(jobId)}`);
      return data;
    },

    async deleteJob(
      jobId: string,
      options?: { deleteExports?: boolean },
    ): Promise<DeleteJobResponse> {
      const qs = options?.deleteExports ? "?delete_exports=true" : "";
      const { data } = await request<DeleteJobResponse>(
        `/jobs/${encodeURIComponent(jobId)}${qs}`,
        { method: "DELETE" },
      );
      return data;
    },

    async getResult(jobId: string): Promise<AnalysisResult> {
      const { data } = await request<AnalysisResult>(
        `/jobs/${encodeURIComponent(jobId)}/result`,
      );
      return data;
    },

    async getCandidateMedia(
      jobId: string,
      candidateId: string,
    ): Promise<CandidateMedia> {
      const { data } = await request<CandidateMedia>(
        `/jobs/${encodeURIComponent(jobId)}/candidates/${encodeURIComponent(candidateId)}/media`,
      );
      return data;
    },

    async getFraming(
      jobId: string,
      candidateId: string,
      params?: FramingParams,
    ): Promise<Framing> {
      const qs = params
        ? `?start_s=${params.start_s}&end_s=${params.end_s}`
        : "";
      const { data } = await request<Framing>(
        `/jobs/${encodeURIComponent(jobId)}/candidates/${encodeURIComponent(candidateId)}/framing${qs}`,
      );
      return data;
    },

    async getClipTimeline(
      jobId: string,
      candidateId: string,
      params?: ClipTimelineParams,
    ): Promise<ClipTimeline> {
      const query = new URLSearchParams();
      if (params?.start_s !== undefined) {
        query.set("start_s", String(params.start_s));
      }
      if (params?.end_s !== undefined) {
        query.set("end_s", String(params.end_s));
      }
      const qs = query.toString();
      const { data } = await request<ClipTimeline>(
        `/jobs/${encodeURIComponent(jobId)}/candidates/${encodeURIComponent(candidateId)}/timeline${qs ? `?${qs}` : ""}`,
      );
      return data;
    },

    async getClipCaptions(
      jobId: string,
      candidateId: string,
    ): Promise<ClipCaptions> {
      const { data } = await request<ClipCaptions>(
        `/jobs/${encodeURIComponent(jobId)}/candidates/${encodeURIComponent(candidateId)}/captions`,
      );
      return data;
    },

    async createExport(
      body: CreateExportRequest,
    ): Promise<{ export: Export; created: boolean }> {
      const { status, data } = await request<Export>("/exports", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { export: data, created: status === 201 };
    },

    async getArchiveStatus(jobId, kind) {
      return (
        await request<ArchiveStatus>(
          `/jobs/${encodeURIComponent(jobId)}/archives/${kind}`,
        )
      ).data;
    },

    async getExport(exportId: string): Promise<Export> {
      const { data } = await request<Export>(
        `/exports/${encodeURIComponent(exportId)}`,
      );
      return data;
    },

    async createHighlights(
      body: CreateHighlightsRequest,
    ): Promise<{ highlights: HighlightsVideo; created: boolean }> {
      const { status, data } = await request<HighlightsVideo>("/highlights", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { highlights: data, created: status === 201 };
    },

    async getHighlights(highlightsId: string): Promise<HighlightsVideo> {
      const { data } = await request<HighlightsVideo>(
        `/highlights/${encodeURIComponent(highlightsId)}`,
      );
      return data;
    },

    resolveUrl(url: string): string {
      return new URL(url, baseOrigin).toString();
    },
  };
}
