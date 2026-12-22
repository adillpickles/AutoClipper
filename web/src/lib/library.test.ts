import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/client";
import type { JobListResponse, JobSummary, Progress } from "@/lib/api/types";
import {
  channelGroups,
  channelKey,
  channelPageHref,
  channelParam,
  countByState,
  coverHue,
  deleteJobs,
  failureReason,
  isDeletable,
  jobDisplayTitle,
  jobHref,
  jobPercent,
  libraryUrl,
  loadAllJobs,
  loadChannels,
  loadStatusCounts,
  matchesChannel,
  matchesQuery,
  NO_CHANNEL,
  parseStateFilter,
  spokenStatus,
} from "@/lib/library";

const { listJobs, listJobChannels, deleteJob } = vi.hoisted(() => ({
  listJobs: vi.fn(),
  listJobChannels: vi.fn(),
  deleteJob: vi.fn(),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({ listJobs, listJobChannels, deleteJob }),
  };
});

function job(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    job_id: "job_1",
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    title: "Synthetic stream 1",
    broadcaster_id: "9100000001",
    broadcaster_display_name: "user_001",
    duration_s: 360,
    thumbnail_url: null,
    candidate_count: 3,
    result_available: true,
    export_count: 0,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-11-26T15:00:00Z",
    started_at: null,
    updated_at: "2026-11-26T15:00:00Z",
    finished_at: null,
    ...overrides,
  };
}

function progress(overrides: Partial<Progress>): Progress {
  return {
    stage: "downloading_audio",
    stage_index: 4,
    stage_count: 6,
    stage_fraction: null,
    message: "Downloading audio",
    ...overrides,
  };
}

function page(
  items: JobSummary[],
  total = items.length,
  next_cursor: string | null = null,
): JobListResponse {
  return {
    items,
    total,
    limit: 100,
    offset: 0,
    has_more: next_cursor !== null,
    next_cursor,
  };
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("jobPercent", () => {
  it("uses the overall estimate when the server has one", () => {
    expect(jobPercent(progress({ overall_fraction: 0.564 }))).toBe(56);
  });

  it("falls back to finished stages plus the current stage's share", () => {
    expect(jobPercent(progress({ stage_fraction: 0.5 }))).toBe(58);
    expect(jobPercent(progress({ stage_index: 1, stage_fraction: null }))).toBe(
      0,
    );
  });

  it("is null without progress", () => {
    expect(jobPercent(null)).toBeNull();
  });
});

describe("titles and links", () => {
  it("names a job by its title, then its file, then its VOD ID", () => {
    expect(jobDisplayTitle(job())).toBe("Synthetic stream 1");
    expect(
      jobDisplayTitle(
        job({ title: null, video_path: "C:\\Videos\\friday_vod.mp4" }),
      ),
    ).toBe("friday_vod.mp4");
    expect(jobDisplayTitle(job({ title: " " }))).toBe("VOD 9000000001");
  });

  it("names an untitled YouTube video without its yt- prefix", () => {
    expect(
      jobDisplayTitle(
        job({ title: null, video_path: null, video_id: "yt-AbCdEfGhIjK" }),
      ),
    ).toBe("YouTube video AbCdEfGhIjK");
  });

  it("falls back to the VOD ID for an untitled Twitch job", () => {
    expect(
      jobDisplayTitle(job({ title: null, video_path: null, video_id: "123" })),
    ).toBe("VOD 123");
  });

  it("opens every job on its job page: results, progress or the error", () => {
    expect(jobHref(job())).toBe("/jobs/job_1/results");
    expect(jobHref(job({ result_available: false }))).toBe(
      "/jobs/job_1/results",
    );
    expect(jobHref(job({ state: "running" }))).toBe("/jobs/job_1/results");
    expect(jobHref(job({ job_id: "job a/b" }))).toBe(
      "/jobs/job%20a%2Fb/results",
    );
  });

  it("links a channel to its page when its login is known", () => {
    expect(channelPageHref(job({ broadcaster_login: "user_002" }))).toBe(
      "/channels?channel=user_002",
    );
    expect(channelPageHref(job({ broadcaster_login: null }))).toBeNull();
    expect(channelPageHref(job({ broadcaster_login: "  " }))).toBeNull();
  });

  it("keeps a YouTube channel apart from a Twitch login with the same name (#376)", () => {
    const twitch = job({ broadcaster_id: "1", broadcaster_login: "samename" });
    const youtube = job({
      job_id: "job_yt",
      video_id: "yt-AbCdEfGhIjK",
      broadcaster_id: "UCabcdefghijklmnopqrstuv",
      broadcaster_login: "samename",
    });
    expect(channelPageHref(youtube)).toBe(
      "/channels?channel=yt%3AUCabcdefghijklmnopqrstuv",
    );
    // An old analysis that kept no channel ID has no page to open.
    expect(channelPageHref({ ...youtube, broadcaster_id: null })).toBeNull();
    expect(channelKey(youtube)).toBe("yt:UCabcdefghijklmnopqrstuv");
    expect(channelParam(youtube)).toBe("yt:UCabcdefghijklmnopqrstuv");
    expect(channelParam(twitch)).toBe("samename");
    expect(matchesChannel(youtube, "samename")).toBe(false);
    expect(matchesChannel(twitch, "yt:UCabcdefghijklmnopqrstuv")).toBe(false);
    expect(matchesChannel(youtube, "yt:UCabcdefghijklmnopqrstuv")).toBe(true);
    expect(matchesChannel(twitch, "samename")).toBe(true);
  });

  it("says why a failed job failed", () => {
    expect(failureReason(job())).toBeNull();
    expect(
      failureReason(
        job({
          state: "failed",
          error: { code: "vod_unavailable", message: "Gone.", details: null },
        }),
      ),
    ).toBe("Gone.");
    expect(failureReason(job({ state: "failed", error: null }))).toBe(
      "The analysis stopped with an error.",
    );
  });

  it("gives a channel's covers one hue, the same every time", () => {
    const a = job({ job_id: "a", video_id: "1" });
    const b = job({ job_id: "b", video_id: "2" });
    expect(coverHue(a)).toBe(coverHue(b));
    expect(coverHue(a)).toBeGreaterThanOrEqual(0);
    expect(coverHue(a)).toBeLessThan(360);
    const other = job({ broadcaster_id: "42" });
    expect(coverHue(other)).not.toBe(coverHue(a));
  });
});

describe("filters", () => {
  it("reads ?state= and ignores anything else", () => {
    expect(parseStateFilter("running")).toBe("running");
    expect(parseStateFilter("bogus")).toBe("all");
    expect(parseStateFilter(null)).toBe("all");
  });

  it("writes the filter and channel into the URL", () => {
    expect(libraryUrl({ state: "all", channel: null })).toBe("/library");
    expect(libraryUrl({ state: "failed", channel: "user_002" })).toBe(
      "/library?state=failed&channel=user_002",
    );
  });

  it("matches search text like the server", () => {
    expect(matchesQuery(job(), "")).toBe(true);
    expect(matchesQuery(job(), "USER_0")).toBe(true);
    expect(matchesQuery(job(), "00001")).toBe(true);
    expect(matchesQuery(job(), "other")).toBe(false);
    // The fields are one string, as on the server: a search can span title and channel.
    expect(matchesQuery(job(), "stream 1 user_001")).toBe(true);
  });

  it("counts jobs per state", () => {
    expect(
      countByState([
        job({ state: "done" }),
        job({ state: "running" }),
        job({ state: "done" }),
      ]),
    ).toEqual({ all: 3, queued: 0, running: 1, done: 2, failed: 0 });
  });

  it("names a channel by its login in any case, its broadcaster ID, or none", () => {
    const tracked = job({ broadcaster_id: "1", broadcaster_login: "user_002" });
    const unknown = job({
      broadcaster_id: null,
      broadcaster_login: null,
      broadcaster_display_name: null,
    });
    expect(matchesChannel(tracked, "user_002")).toBe(true);
    expect(matchesChannel(tracked, "USER_002")).toBe(true);
    expect(matchesChannel(tracked, "1")).toBe(true);
    expect(matchesChannel(tracked, "user_003")).toBe(false);
    expect(matchesChannel(tracked, NO_CHANNEL)).toBe(false);
    expect(matchesChannel(unknown, NO_CHANNEL)).toBe(true);
    expect(matchesChannel(unknown, "user_002")).toBe(false);
  });
});

describe("spokenStatus", () => {
  function running(overall_fraction: number, eta_s: number) {
    return job({
      state: "running",
      progress: progress({ overall_fraction, eta_s }),
    });
  }

  it("says a running job's share and time left", () => {
    expect(spokenStatus(running(0.56, 240))).toBe(
      "Running, 56%, about 4 minutes left",
    );
    expect(spokenStatus(running(0.9, 30))).toBe(
      "Running, 90%, less than a minute left",
    );
    expect(spokenStatus(running(0.1, 4500))).toBe(
      "Running, 10%, about 1 hour 15 min left",
    );
    expect(spokenStatus(job({ state: "running", progress: null }))).toBe(
      "Running",
    );
  });

  it("says where a queued job is in line", () => {
    expect(spokenStatus(job({ state: "queued", queue_position: 2 }))).toBe(
      "Queued, 2nd in line",
    );
    expect(spokenStatus(job({ state: "queued", queue_position: null }))).toBe(
      "Queued",
    );
  });

  it("says done, failed or interrupted", () => {
    expect(spokenStatus(job())).toBe("Done");
    expect(
      spokenStatus(
        job({
          state: "failed",
          error: { code: "vod_unavailable", message: "Gone.", details: null },
        }),
      ),
    ).toBe("Failed");
    expect(
      spokenStatus(
        job({
          state: "failed",
          error: { code: "interrupted", message: "Stopped.", details: null },
        }),
      ),
    ).toBe("Interrupted");
  });
});

describe("channelGroups", () => {
  it("turns the server's channels into sections, swapping in polled analyses", () => {
    const polled = job({ job_id: "a", state: "running" });
    const groups = channelGroups(
      [
        {
          key: "1",
          channel: "user_002",
          broadcaster_id: "1",
          broadcaster_login: "user_002",
          broadcaster_display_name: "User Two",
          profile_image_url: "https://example.test/j.png",
          vod_count: 30,
          latest_created_at: "2026-11-27T10:00:00Z",
          jobs: [job({ job_id: "a" }), job({ job_id: "d" })],
        },
        {
          key: "2",
          channel: "2",
          broadcaster_id: "2",
          broadcaster_login: null,
          broadcaster_display_name: "user_003",
          profile_image_url: null,
          vod_count: 1,
          latest_created_at: "2026-11-26T10:00:00Z",
          jobs: [job({ job_id: "c" })],
        },
        {
          key: "yt:UCabcdefghijklmnopqrstuv",
          channel: "yt:UCabcdefghijklmnopqrstuv",
          broadcaster_id: "UCabcdefghijklmnopqrstuv",
          broadcaster_login: "samename",
          broadcaster_display_name: "On YouTube",
          profile_image_url: null,
          vod_count: 1,
          latest_created_at: "2026-11-25T10:00:00Z",
          jobs: [],
        },
        {
          key: NO_CHANNEL,
          channel: NO_CHANNEL,
          broadcaster_id: null,
          broadcaster_login: null,
          broadcaster_display_name: null,
          profile_image_url: null,
          vod_count: 1,
          latest_created_at: "2026-11-28T10:00:00Z",
          jobs: [job({ job_id: "b" })],
        },
      ],
      new Map([["a", polled]]),
    );
    expect(
      groups.map(({ key, param, name, avatarUrl, href, count, latestAt }) => ({
        key,
        param,
        name,
        avatarUrl,
        href,
        count,
        latestAt,
      })),
    ).toEqual([
      {
        key: "1",
        param: "user_002",
        name: "User Two",
        avatarUrl: "https://example.test/j.png",
        href: "/channels?channel=user_002",
        // The channel's count, not how many of its analyses came along.
        count: 30,
        latestAt: "2026-11-27T10:00:00Z",
      },
      {
        key: "2",
        // No login: the broadcaster ID, and no page to link to.
        param: "2",
        name: "user_003",
        avatarUrl: null,
        href: null,
        count: 1,
        latestAt: "2026-11-26T10:00:00Z",
      },
      {
        key: "yt:UCabcdefghijklmnopqrstuv",
        param: "yt:UCabcdefghijklmnopqrstuv",
        name: "On YouTube",
        avatarUrl: null,
        href: "/channels?channel=yt%3AUCabcdefghijklmnopqrstuv",
        count: 1,
        latestAt: "2026-11-25T10:00:00Z",
      },
      {
        key: NO_CHANNEL,
        param: NO_CHANNEL,
        name: "Unknown channel",
        avatarUrl: null,
        href: null,
        count: 1,
        latestAt: "2026-11-28T10:00:00Z",
      },
    ]);
    expect(groups[0].jobs).toEqual([polled, job({ job_id: "d" })]);
  });
});

describe("requests", () => {
  it("loads every page of a view", async () => {
    listJobs
      .mockResolvedValueOnce(page([job({ job_id: "a" })], 2, "after-a"))
      .mockResolvedValueOnce(page([job({ job_id: "b" })], 2));
    const jobs = await loadAllJobs({ q: "user" });
    expect(jobs.map((item) => item.job_id)).toEqual(["a", "b"]);
    expect(listJobs).toHaveBeenNthCalledWith(1, {
      q: "user",
      limit: 100,
      before: undefined,
    });
    expect(listJobs).toHaveBeenNthCalledWith(2, {
      q: "user",
      limit: 100,
      before: "after-a",
    });
  });

  it("counts each state with one limit=1 request", async () => {
    const totals: Record<string, number> = {
      all: 9,
      running: 1,
      queued: 2,
      done: 5,
      failed: 1,
    };
    listJobs.mockImplementation(({ state }: { state?: string }) =>
      Promise.resolve(page([], totals[state ?? "all"])),
    );
    expect(await loadStatusCounts("stream")).toEqual(totals);
    expect(listJobs).toHaveBeenCalledTimes(5);
    expect(listJobs).toHaveBeenCalledWith({
      q: "stream",
      channel: undefined,
      state: "failed",
      limit: 1,
    });
    expect(listJobs).toHaveBeenCalledWith({
      q: "stream",
      channel: undefined,
      state: undefined,
      limit: 1,
    });

    // Within a channel, the server counts only its analyses.
    await loadStatusCounts("", "user_002");
    expect(listJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ q: undefined, channel: "user_002" }),
    );
  });

  it("loads By channel's channels with a row of analyses each", async () => {
    const response = { items: [], total: 0 };
    listJobChannels.mockResolvedValue(response);
    expect(await loadChannels("stream", "done")).toBe(response);
    expect(listJobChannels).toHaveBeenCalledExactlyOnceWith({
      q: "stream",
      state: "done",
      jobs_per_channel: 20,
    });
  });
});

describe("deleting", () => {
  it("deletes only finished or failed jobs with no render in progress", () => {
    expect(isDeletable(job())).toBe(true);
    expect(isDeletable(job({ state: "failed" }))).toBe(true);
    expect(isDeletable(job({ state: "running" }))).toBe(false);
    expect(isDeletable(job({ state: "queued" }))).toBe(false);
    const render = {
      render_id: "exp_1",
      kind: "export" as const,
      candidate_id: "c001",
      file_available: false,
      download_url: null,
      duration_s: 30,
      created_at: "2026-11-26T15:01:00Z",
      finished_at: null,
    };
    // A queued render is cancelled with its job; a running one blocks it (§ 3.8).
    expect(
      isDeletable(job({ exports: [{ ...render, state: "queued" }] })),
    ).toBe(true);
    expect(
      isDeletable(job({ exports: [{ ...render, state: "running" }] })),
    ).toBe(false);
  });

  it("deletes several jobs a few at a time and reports each failure", async () => {
    let inFlight = 0;
    let most = 0;
    deleteJob.mockImplementation(async (jobId: string) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      if (jobId === "b") throw new Error("busy");
      if (jobId === "d") throw new TypeError("Failed to fetch");
      return { job_id: jobId, deleted: true, deleted_files: 0 };
    });

    const outcome = await deleteJobs(["a", "b", "c", "d", "e"], {
      deleteExports: true,
      fallback: "Can't reach the server.",
      errorMessage: (error) =>
        error instanceof Error && error.message === "busy" ? "Busy." : null,
    });

    expect(outcome).toEqual({
      deleted: ["a", "c", "e"],
      failed: [
        { jobId: "b", message: "Busy." },
        { jobId: "d", message: "Can't reach the server." },
      ],
      // These answers don't list the jobs that went: an older one may be the row now.
      mayRevealOlder: true,
      alreadyGone: [],
    });
    expect(deleteJob).toHaveBeenCalledWith("a", { deleteExports: true });
    expect(most).toBeLessThanOrEqual(3);
  });

  it("knows a whole-row delete leaves nothing older behind", async () => {
    deleteJob.mockImplementation(async (jobId: string) => ({
      job_id: jobId,
      deleted: true,
      deleted_files: 0,
      deleted_job_ids: [jobId, `${jobId}_older`],
    }));
    await expect(
      deleteJobs(["a", "b"], { fallback: "x", errorMessage: () => null }),
    ).resolves.toEqual({
      deleted: ["a", "b"],
      failed: [],
      mayRevealOlder: false,
      alreadyGone: [],
    });
  });

  it("counts a job that is already gone as deleted, and says so", async () => {
    deleteJob.mockImplementation(async (jobId: string) => {
      if (jobId === "gone") {
        throw new ApiRequestError(404, {
          code: "job_not_found",
          message: "This analysis no longer exists.",
          details: null,
        });
      }
      return {
        job_id: jobId,
        deleted: true,
        deleted_files: 0,
        deleted_job_ids: [jobId],
      };
    });
    await expect(
      deleteJobs(["a", "gone"], {
        fallback: "x",
        errorMessage: (error) =>
          error instanceof ApiRequestError ? error.error.message : null,
      }),
    ).resolves.toEqual({
      deleted: ["a", "gone"],
      failed: [],
      mayRevealOlder: false,
      alreadyGone: ["gone"],
    });
  });

  it("does nothing for no jobs", async () => {
    await expect(
      deleteJobs([], { fallback: "x", errorMessage: () => null }),
    ).resolves.toEqual({
      deleted: [],
      failed: [],
      mayRevealOlder: false,
      alreadyGone: [],
    });
    expect(deleteJob).not.toHaveBeenCalled();
  });
});
