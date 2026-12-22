import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/client";
import type { JobSummary, Progress } from "@/lib/api/types";
import {
  countByState,
  deleteJobs,
  jobPercent,
  matchesQuery,
  spokenStatus,
} from "./library";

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

function progress(overrides: Partial<Progress> = {}): Progress {
  return {
    stage: "downloading_audio",
    stage_index: 4,
    stage_count: 6,
    stage_fraction: null,
    message: "Downloading audio",
    ...overrides,
  };
}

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

afterEach(() => {
  vi.resetAllMocks();
});

describe("jobPercent with hostile progress", () => {
  it("clamps and ignores non-finite overall estimates", () => {
    expect(jobPercent(null)).toBeNull();
    expect(jobPercent(progress({ overall_fraction: 0.564 }))).toBe(56);
    expect(jobPercent(progress({ overall_fraction: 1.4 }))).toBe(100);
    expect(jobPercent(progress({ overall_fraction: -0.2 }))).toBe(0);
    expect(
      jobPercent(
        progress({
          overall_fraction: Number.NaN,
          stage_index: 2,
          stage_fraction: null,
        }),
      ),
    ).toBe(17);
    expect(
      jobPercent(
        progress({
          overall_fraction: Infinity,
          stage_index: 2,
          stage_fraction: null,
        }),
      ),
    ).toBe(17);
    expect(
      jobPercent(
        progress({
          overall_fraction: -Infinity,
          stage_index: 2,
          stage_fraction: null,
        }),
      ),
    ).toBe(17);
  });

  it("clamps stage fractions and handles bad stage counts", () => {
    expect(jobPercent(progress({ stage_count: 0 }))).toBeNull();
    expect(jobPercent(progress({ stage_count: -1 }))).toBeNull();
    expect(jobPercent(progress({ stage_index: 0 }))).toBeNull();
    expect(jobPercent(progress({ stage_index: -1 }))).toBeNull();
    expect(
      jobPercent(progress({ stage_index: 1, stage_fraction: Number.NaN })),
    ).toBe(0);
    expect(jobPercent(progress({ stage_index: 1, stage_fraction: 2 }))).toBe(
      17,
    );
    expect(jobPercent(progress({ stage_index: 1, stage_fraction: -1 }))).toBe(
      0,
    );
    expect(jobPercent(progress({ stage_index: 9, stage_fraction: 1 }))).toBe(
      100,
    );
  });
});

describe("countByState and matchesQuery edge cases", () => {
  it("ignores unknown states instead of adding NaN keys", () => {
    const counts = countByState([
      job({ state: "done" }),
      job({ state: "cancelled" as never }),
    ]);
    expect(counts).toEqual({
      all: 2,
      queued: 0,
      running: 0,
      done: 1,
      failed: 0,
    });
    expect(Object.keys(counts)).toHaveLength(5);
    for (const value of Object.values(counts)) {
      expect(Number.isNaN(value)).toBe(false);
    }
  });

  it("treats blank and padded queries like the server's trimmed filter", () => {
    expect(matchesQuery(job(), "   ")).toBe(true);
    expect(matchesQuery(job(), null as unknown as string)).toBe(true);
    expect(matchesQuery(job(), undefined as unknown as string)).toBe(true);
    expect(matchesQuery(job(), " stream ")).toBe(true);
    expect(matchesQuery(job(), "STREAM 1 USER_001")).toBe(true);
    expect(matchesQuery(job({ title: null }), "9000000001")).toBe(true);
    expect(
      matchesQuery(
        job({ title: null, broadcaster_display_name: null }),
        "other",
      ),
    ).toBe(false);
  });
});

describe("spokenStatus edge cases", () => {
  it("rounds spoken ETAs at boundaries and ignores bad values", () => {
    const running = (eta_s: number, fraction = 0.5) =>
      job({
        state: "running",
        progress: progress({ overall_fraction: fraction, eta_s }),
      });
    expect(spokenStatus(running(0))).toBe(
      "Running, 50%, less than a minute left",
    );
    expect(spokenStatus(running(59))).toBe(
      "Running, 50%, less than a minute left",
    );
    expect(spokenStatus(running(60))).toBe("Running, 50%, about 1 minute left");
    expect(spokenStatus(running(90))).toBe(
      "Running, 50%, about 2 minutes left",
    );
    expect(spokenStatus(running(3599))).toBe("Running, 50%, about 1 hour left");
    expect(spokenStatus(running(3660))).toBe(
      "Running, 50%, about 1 hour 1 min left",
    );
    expect(spokenStatus(running(Number.NaN))).toBe("Running, 50%");
    expect(spokenStatus(running(-5))).toBe("Running, 50%");
  });

  it("keeps the queued ordinal and failure wording for sparse jobs", () => {
    expect(spokenStatus(job({ state: "queued", queue_position: 0 }))).toBe(
      "Queued",
    );
    expect(spokenStatus(job({ state: "queued", queue_position: 3 }))).toBe(
      "Queued, 3rd in line",
    );
    expect(spokenStatus(job({ state: "failed", error: null }))).toBe("Failed");
    expect(
      spokenStatus(
        job({
          state: "failed",
          error: { code: "new_failure", message: "x", details: null },
        }),
      ),
    ).toBe("Failed");
  });
});

describe("deleteJobs hostile responses", () => {
  it("falls back when errorMessage returns null", async () => {
    deleteJob.mockImplementation(async (jobId: string) => {
      if (jobId === "bad")
        throw new ApiRequestError(500, {
          code: "internal_error",
          message: "boom",
          details: null,
        });
      return { job_id: jobId, deleted: true, deleted_files: 0 };
    });
    const outcome = await deleteJobs(["ok", "bad"], {
      fallback: "fallback",
      errorMessage: () => null,
    });
    expect(outcome.deleted).toEqual(["ok"]);
    expect(outcome.failed).toEqual([{ jobId: "bad", message: "fallback" }]);
    expect(outcome.mayRevealOlder).toBe(true);
  });

  it("keeps duplicates and order stable", async () => {
    deleteJob.mockImplementation(async (jobId: string) => ({
      job_id: jobId,
      deleted: true,
      deleted_files: 0,
      deleted_job_ids: [jobId],
    }));
    const outcome = await deleteJobs(["a", "b", "a"], {
      fallback: "x",
      errorMessage: () => null,
    });
    expect(outcome.deleted).toEqual(["a", "b", "a"]);
    expect(outcome.failed).toEqual([]);
    expect(outcome.alreadyGone).toEqual([]);
  });
});
