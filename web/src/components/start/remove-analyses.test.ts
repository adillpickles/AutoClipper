import { describe, expect, it } from "vitest";

import { ApiRequestError } from "@/lib/api/errors";
import type { JobOptions, JobSummary, ListJobsParams } from "@/lib/api/types";

import { clearAnalyses, planClear, removeAnalysis } from "./remove-analyses";

function job(id: string, overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    job_id: id,
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    title: id,
    broadcaster_id: null,
    broadcaster_display_name: null,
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

function ranged(startS: number): JobOptions {
  return {
    range_start_s: startS,
    range_end_s: null,
    clip_length: "auto",
    outputs: { clips: true, highlights: false },
    layout: null,
    caption_style: null,
    captions: null,
  };
}

/**
 * A library like the server's (§ 3.7): `shown` rows are listed; deleting one shows the job
 * `hidden` keeps behind it. `refuse` makes a delete fail with that error.
 */
function library(
  shown: JobSummary[],
  hidden: Record<string, JobSummary> = {},
  refuse: Record<string, ApiRequestError> = {},
) {
  let rows = [...shown];
  const deleted: string[] = [];
  return {
    deleted,
    rows: () => rows,
    finish(id: string) {
      rows = rows.map((row) =>
        row.job_id === id ? { ...row, state: "done" as const } : row,
      );
    },
    client: {
      async listJobs(params: ListJobsParams = {}) {
        const items = rows.filter(
          (row) => !params.q || row.video_id.includes(params.q),
        );
        return {
          items,
          total: items.length,
          limit: params.limit ?? 20,
          offset: 0,
          has_more: false,
          next_cursor: null,
        };
      },
      async deleteJob(jobId: string) {
        if (refuse[jobId]) throw refuse[jobId];
        const index = rows.findIndex((row) => row.job_id === jobId);
        if (index < 0) {
          throw new ApiRequestError(404, {
            code: "job_not_found",
            message: "No job with that ID.",
            details: null,
          });
        }
        deleted.push(jobId);
        const behind = hidden[jobId];
        rows = behind
          ? [...rows.slice(0, index), behind, ...rows.slice(index + 1)]
          : rows.filter((row) => row.job_id !== jobId);
        return { job_id: jobId, deleted: true as const, deleted_files: 0 };
      },
    },
  };
}

const OLDER = "2026-11-20T15:00:00Z";

const BUSY = new ApiRequestError(409, {
  code: "job_in_progress",
  message: "A clip of this analysis is rendering.",
  details: null,
});

describe("removeAnalysis", () => {
  it("deletes the row and the older analysis it reveals, not the VOD's other rows", async () => {
    const lib = library([job("a"), job("ranged", { options: ranged(60) })], {
      a: job("a_old", { created_at: OLDER }),
    });
    await removeAnalysis(lib.client, job("a"));
    expect(lib.deleted).toEqual(["a", "a_old"]);
    expect(lib.rows().map((row) => row.job_id)).toEqual(["ranged"]);
  });

  it("counts a job that's already gone as removed", async () => {
    const lib = library([]);
    await expect(
      removeAnalysis(lib.client, job("gone")),
    ).resolves.toBeUndefined();
  });

  it("throws what the server refuses", async () => {
    const lib = library([job("a")], {}, { a: BUSY });
    await expect(removeAnalysis(lib.client, job("a"))).rejects.toBe(BUSY);
  });
});

describe("Clear all", () => {
  it("counts by VOD and keeps a job that was running when it counted, even once it's done", async () => {
    const lib = library(
      [
        job("a"),
        job("a_file", { video_path: "/videos/a.mp4" }),
        job("b", { video_id: "9000000002" }),
        job("run", { video_id: "9000000003", state: "running" }),
      ],
      { b: job("b_old", { video_id: "9000000002", created_at: OLDER }) },
    );
    const plan = await planClear(lib.client);
    expect(plan.vodCount).toBe(2);
    expect([...plan.activeIds]).toEqual(["run"]);

    // It finishes between the count and the confirm.
    lib.finish("run");
    const progress: number[] = [];
    const outcome = await clearAnalyses(lib.client, plan, (done) =>
      progress.push(done),
    );
    expect(outcome).toEqual({ removed: 2, failed: 0, error: null });
    expect(progress).toEqual([1, 2]);
    expect([...lib.deleted].sort()).toEqual(["a", "a_file", "b", "b_old"]);
    expect(lib.rows().map((row) => row.job_id)).toEqual(["run"]);
  });

  it("only follows the older analyses of the rows it deleted", async () => {
    // Behind "a" sits an older analysis of another range: another row, not counted.
    const lib = library([job("a")], {
      a: job("other", { created_at: OLDER, options: ranged(600) }),
    });
    await clearAnalyses(lib.client, await planClear(lib.client));
    expect(lib.deleted).toEqual(["a"]);
  });

  it("says what went wrong, and takes a job already gone as removed", async () => {
    const lib = library(
      [job("a"), job("b", { video_id: "9000000002" })],
      {},
      { b: BUSY },
    );
    const plan = await planClear(lib.client);
    // "a" goes away before the confirm (in another tab).
    await lib.client.deleteJob("a");
    expect(await clearAnalyses(lib.client, plan)).toEqual({
      removed: 1,
      failed: 1,
      error: "A clip of this analysis is rendering.",
    });
  });
});
