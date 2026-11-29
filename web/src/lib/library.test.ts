import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobListResponse, JobSummary, Progress } from "@/lib/api/types";
import {
  channelKey,
  countByState,
  groupByChannel,
  jobDisplayTitle,
  jobHref,
  jobPercent,
  libraryUrl,
  loadAllJobs,
  loadStatusCounts,
  matchesQuery,
  NO_CHANNEL,
  parseStateFilter,
} from "@/lib/library";

const listJobs = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({
  getApiClient: () => ({ listJobs }),
}));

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

  it("opens results once they're on disk, else the job page", () => {
    expect(jobHref(job())).toBe("/jobs/job_1/results");
    expect(jobHref(job({ result_available: false }))).toBe("/jobs/job_1");
    expect(jobHref(job({ state: "running" }))).toBe("/jobs/job_1");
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
    expect(libraryUrl({ state: "failed", channel: "9100000001" })).toBe(
      "/library?state=failed&channel=9100000001",
    );
  });

  it("matches search text like the server", () => {
    expect(matchesQuery(job(), "")).toBe(true);
    expect(matchesQuery(job(), "USER_0")).toBe(true);
    expect(matchesQuery(job(), "00001")).toBe(true);
    expect(matchesQuery(job(), "other")).toBe(false);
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
});

describe("groupByChannel", () => {
  it("groups by broadcaster, newest first, with unknown channels last", () => {
    const groups = groupByChannel([
      job({
        job_id: "a",
        broadcaster_id: "1",
        broadcaster_display_name: "Jynxzi",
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
        broadcaster_display_name: "Kai Cenat",
        created_at: "2026-11-26T10:00:00Z",
      }),
      job({
        job_id: "d",
        broadcaster_id: "1",
        broadcaster_display_name: "Jynxzi",
        profile_image_url: null,
        created_at: "2026-11-25T10:00:00Z",
      }),
    ]);
    expect(groups).toEqual([
      {
        key: "1",
        name: "Jynxzi",
        avatarUrl: "https://example.test/j.png",
        count: 2,
        latestAt: "2026-11-27T10:00:00Z",
      },
      {
        key: "2",
        name: "Kai Cenat",
        avatarUrl: null,
        count: 1,
        latestAt: "2026-11-26T10:00:00Z",
      },
      {
        key: NO_CHANNEL,
        name: "Unknown channel",
        avatarUrl: null,
        count: 1,
        latestAt: "2026-11-28T10:00:00Z",
      },
    ]);
  });

  it("falls back to the login when there is no broadcaster ID", () => {
    expect(
      channelKey(job({ broadcaster_id: null, broadcaster_login: "jynxzi" })),
    ).toBe("jynxzi");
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
