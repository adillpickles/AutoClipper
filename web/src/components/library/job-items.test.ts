import { describe, expect, it } from "vitest";

import { clipCount, jobDate } from "@/components/library/job-items";
import type { JobRenderSummary, JobSummary } from "@/lib/api/types";

function render(
  candidateId: string,
  overrides: Partial<JobRenderSummary> = {},
): JobRenderSummary {
  return {
    render_id: `exp_${candidateId}_${Math.random().toString(36).slice(2)}`,
    kind: "export",
    candidate_id: candidateId,
    state: "done",
    file_available: true,
    download_url: null,
    duration_s: 30,
    created_at: "2026-11-26T15:00:00Z",
    finished_at: "2026-11-26T15:01:00Z",
    ...overrides,
  };
}

const job = (overrides: Partial<JobSummary>) =>
  ({
    state: "done",
    export_count: 0,
    exports: [],
    created_at: "2026-11-26T15:00:00Z",
    finished_at: "2026-11-26T15:02:00Z",
    ...overrides,
  }) as JobSummary;

describe("clipCount", () => {
  it("counts each moment once, however often it was exported again", () => {
    const exports = [
      render("c001"),
      render("c002"),
      render("c003"),
      render("c003"), // edited and exported again in the editor
      render("c004", { state: "running" }),
      render("c005", { file_available: false }),
    ];
    expect(clipCount(job({ export_count: 4, exports }))).toBe(3);
  });

  it("falls back to the export total when the exports aren't listed", () => {
    expect(clipCount(job({ export_count: 10 }))).toBe(10);
  });
});

describe("jobDate", () => {
  it("dates a finished analysis by when it finished, anything else by when it was submitted", () => {
    expect(jobDate(job({})).label).toBe("Analyzed");
    for (const state of ["queued", "running", "failed"] as const) {
      expect(jobDate(job({ state })).label).toBe("Submitted");
    }
  });
});
