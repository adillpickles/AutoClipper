import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/client";
import type { JobListResponse, JobSummary, Progress } from "@/lib/api/types";
import {
  channelKey,
  channelPageHref,
  channelParam,
  countByState,
  coverHue,
  deleteJobs,
  failureReason,
  filterJobs,
  groupByChannel,
  isDeletable,
  jobDisplayTitle,
  jobHref,
  jobPercent,
  libraryUrl,
  loadAllJobs,
  loadStatusCounts,
  matchesChannel,
  matchesQuery,
  NO_CHANNEL,
  parseStateFilter,
  spokenStatus,
} from "@/lib/library";

const { listJobs, deleteJob } = vi.hoisted(() => ({
  listJobs: vi.fn(),
  deleteJob: vi.fn(),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return { ...actual, getApiClient: () => ({ listJobs, deleteJob }) };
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
    // The Channels page is Twitch's: a YouTube channel has none.
    expect(channelPageHref(youtube)).toBeNull();
    expect(channelKey(youtube)).toBe("yt:UCabcdefghijklmnopqrstuv");
    expect(channelParam(youtube)).toBe("yt:UCabcdefghijklmnopqrstuv");
    expect(channelParam(twitch)).toBe("samename");
    expect(matchesChannel(youtube, "samename")).toBe(false);
    expect(matchesChannel(twitch, "yt:UCabcdefghijklmnopqrstuv")).toBe(false);
    expect(matchesChannel(youtube, "yt:UCabcdefghijklmnopqrstuv")).toBe(true);
    expect(matchesChannel(twitch, "samename")).toBe(true);
    const groups = groupByChannel([youtube, twitch]);
    expect(groups.map((g) => [g.param, g.href, g.count])).toEqual([
      ["yt:UCabcdefghijklmnopqrstuv", null, 1],
      ["samename", "/channels?channel=samename", 1],
    ]);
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

  it("narrows a loaded library to a channel and search, then a state, counting before the state", () => {
    const tracked = {
      broadcaster_id: "1",
      broadcaster_login: "user_002",
      broadcaster_display_name: "user_002",
    };
    const library = [
      job({ ...tracked, job_id: "j1", title: "Ranked grind", state: "done" }),
      job({ ...tracked, job_id: "j2", title: "Ranked again", state: "failed" }),
      job({ ...tracked, job_id: "j3", title: "Chatting", state: "running" }),
      job({
        job_id: "k1",
        title: "Ranked with a friend",
        broadcaster_id: "2",
        broadcaster_login: "user_003",
        broadcaster_display_name: "user_003",
      }),
    ];
    const ids = (jobs: JobSummary[]) => jobs.map((item) => item.job_id);

    const everything = filterJobs(library, {
      query: "",
      filter: "all",
      channel: null,
    });
    expect(ids(everything.items)).toEqual(["j1", "j2", "j3", "k1"]);
    expect(everything.counts).toEqual({
      all: 4,
      queued: 0,
      running: 1,
      done: 2,
      failed: 1,
    });

    expect(
      ids(
        filterJobs(library, { query: "", filter: "all", channel: "user_002" })
          .items,
      ),
    ).toEqual(["j1", "j2", "j3"]);

    const searched = filterJobs(library, {
      query: "ranked",
      filter: "done",
      channel: "user_002",
    });
    expect(ids(searched.items)).toEqual(["j1"]);
    // The chips count each state within the channel and search, whatever the state filter.
    expect(searched.counts).toEqual({
      all: 2,
      queued: 0,
      running: 0,
      done: 1,
      failed: 1,
    });

    expect(
      filterJobs(library, { query: "", filter: "queued", channel: "1" }).items,
    ).toEqual([]);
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

describe("groupByChannel", () => {
  it("groups by broadcaster, newest first, with unknown channels last", () => {
    const groups = groupByChannel([
      job({
        job_id: "a",
        broadcaster_id: "1",
        broadcaster_display_name: "user_002",
        profile_image_url: "https://example.test/j.png",
        created_at: "2026-11-27T10:00:00Z",
      }),
      job({
        job_id: "b",
        broadcaster_id: null,
        broadcaster_display_name: null,
        created_at: "2026-11-28T10:00:00Z",
      }),
      job({
        job_id: "c",
        broadcaster_id: "2",
        broadcaster_display_name: "user_003",
        created_at: "2026-11-26T10:00:00Z",
      }),
      job({
        job_id: "d",
        broadcaster_id: "1",
        // Only the older job has the login; the card links with it all the same.
        broadcaster_login: "user_002",
        broadcaster_display_name: "user_002",
        profile_image_url: null,
        created_at: "2026-11-25T10:00:00Z",
      }),
    ]);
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
        name: "user_002",
        avatarUrl: "https://example.test/j.png",
        href: "/channels?channel=user_002",
        count: 2,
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
        key: NO_CHANNEL,
        param: NO_CHANNEL,
        name: "Unknown channel",
        avatarUrl: null,
        href: null,
        count: 1,
        latestAt: "2026-11-28T10:00:00Z",
      },
    ]);
    // Each channel keeps its analyses in the order given (newest first).
    expect(
      groups.map((group) => group.jobs.map((item) => item.job_id)),
    ).toEqual([["a", "d"], ["c"], ["b"]]);
  });

  it("falls back to the login when there is no broadcaster ID", () => {
    expect(
      channelKey(job({ broadcaster_id: null, broadcaster_login: "user_002" })),
    ).toBe("user_002");
  });
});

describe("requests", () => {
  it("loads every page for grouping", async () => {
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
      state: "failed",
      limit: 1,
    });
    expect(listJobs).toHaveBeenCalledWith({
      q: "stream",
      state: undefined,
      limit: 1,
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
