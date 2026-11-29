import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobListResponse, JobSummary, Progress } from "@/lib/api/types";
import {
  channelKey,
  countByState,
  filterJobs,
  groupByChannel,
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
    expect(libraryUrl({ state: "failed", channel: "jynxzi" })).toBe(
      "/library?state=failed&channel=jynxzi",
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
    const jynxzi = job({ broadcaster_id: "1", broadcaster_login: "jynxzi" });
    const unknown = job({
      broadcaster_id: null,
      broadcaster_login: null,
      broadcaster_display_name: null,
    });
    expect(matchesChannel(jynxzi, "jynxzi")).toBe(true);
    expect(matchesChannel(jynxzi, "Jynxzi")).toBe(true);
    expect(matchesChannel(jynxzi, "1")).toBe(true);
    expect(matchesChannel(jynxzi, "kaicenat")).toBe(false);
    expect(matchesChannel(jynxzi, NO_CHANNEL)).toBe(false);
    expect(matchesChannel(unknown, NO_CHANNEL)).toBe(true);
    expect(matchesChannel(unknown, "jynxzi")).toBe(false);
  });

  it("narrows a loaded library to a channel and search, then a state, counting before the state", () => {
    const jynxzi = {
      broadcaster_id: "1",
      broadcaster_login: "jynxzi",
      broadcaster_display_name: "Jynxzi",
    };
    const library = [
      job({ ...jynxzi, job_id: "j1", title: "Ranked grind", state: "done" }),
      job({ ...jynxzi, job_id: "j2", title: "Ranked again", state: "failed" }),
      job({ ...jynxzi, job_id: "j3", title: "Chatting", state: "running" }),
      job({
        job_id: "k1",
        title: "Ranked with Kai",
        broadcaster_id: "2",
        broadcaster_login: "kaicenat",
        broadcaster_display_name: "Kai Cenat",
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
        filterJobs(library, { query: "", filter: "all", channel: "jynxzi" })
          .items,
      ),
    ).toEqual(["j1", "j2", "j3"]);

    const searched = filterJobs(library, {
      query: "ranked",
      filter: "done",
      channel: "jynxzi",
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
        // Only the older job has the login; the card links with it all the same.
        broadcaster_login: "jynxzi",
        broadcaster_display_name: "Jynxzi",
        profile_image_url: null,
        created_at: "2026-11-25T10:00:00Z",
      }),
    ]);
    expect(groups).toEqual([
      {
        key: "1",
        param: "jynxzi",
        name: "Jynxzi",
        avatarUrl: "https://example.test/j.png",
        count: 2,
        latestAt: "2026-11-27T10:00:00Z",
      },
      {
        key: "2",
        // No login: the broadcaster ID.
        param: "2",
        name: "Kai Cenat",
        avatarUrl: null,
        count: 1,
        latestAt: "2026-11-26T10:00:00Z",
      },
      {
        key: NO_CHANNEL,
        param: NO_CHANNEL,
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
