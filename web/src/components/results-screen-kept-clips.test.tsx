// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ResultsScreen } from "@/components/results-screen";
import type {
  AnalysisResult,
  Candidate,
  CandidateMedia,
  Export,
  JobRenderSummary,
} from "@/lib/api/types";
import { makeJob, makeSummary, startAt } from "@/test/results-page";

// Clips the server finished stay on the results page after the stream's video was deleted, also in
// a browser that never opened this analysis before.

const api = vi.hoisted(() => ({
  getJob: vi.fn(),
  getJobStatuses: vi.fn(),
  getHealth: vi.fn(),
  getResult: vi.fn(),
  getCandidateMedia: vi.fn(),
  createExport: vi.fn(),
  getExport: vi.fn(),
  resolveUrl: vi.fn((url: string) => url),
  reanalyzeJob: vi.fn(),
}));

vi.mock("next/navigation", async () => {
  const { useTestPathname, useTestSearchParams } =
    await import("@/test/results-page");
  return {
    useParams: () => ({ jobId: "job_1" }),
    useRouter: () => ({ push: vi.fn() }),
    usePathname: useTestPathname,
    useSearchParams: useTestSearchParams,
  };
});

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 10,
  getApiClient: () => api,
}));

const CANDIDATES: Candidate[] = [1, 2, 3].map((rank) => ({
  candidate_id: `c00${rank}`,
  rank,
  score: 10 - rank,
  start_s: 30 * rank,
  end_s: 30 * rank + 20,
  source: "discovered",
  n_viewer_clips: 0,
  top_signals: ["chat_msg_rate_z"],
}));

const RESULT: AnalysisResult = {
  schema_version: "1.0",
  generated_at: "2026-11-20T12:00:00Z",
  vod: {
    video_id: "9000000001",
    title: "Synthetic stream 1",
    broadcaster_id: "9100000001",
    broadcaster_display_name: "user_001",
    duration_s: 360,
    created_at: "2026-11-12T18:00:00Z",
  },
  scorer: { kind: "mock", name: "mock", run_id: null },
  n_viewer_clips_total: 0,
  warnings: [],
  candidates: CANDIDATES,
};

const MISSING = "The video file for this analysis is missing.";

function missingMedia(candidateId: string): CandidateMedia {
  return {
    job_id: "job_1",
    candidate_id: candidateId,
    video_id: "9000000001",
    preview: {
      status: "unavailable",
      kind: null,
      url: null,
      media_start_s: null,
      media_end_s: null,
      reason: "local_file_missing",
      message: MISSING,
    },
    export: {
      status: "unavailable",
      reason: "local_file_missing",
      message: MISSING,
      min_start_s: null,
      max_end_s: null,
      max_duration_s: null,
      layouts: [],
    },
  };
}

function made(
  renderId: string,
  candidateId: string,
  overrides: Partial<JobRenderSummary> = {},
): JobRenderSummary {
  return {
    render_id: renderId,
    kind: "export",
    candidate_id: candidateId,
    state: "done",
    file_available: true,
    download_url: `/api/v1/exports/${renderId}/file`,
    duration_s: 20,
    created_at: "2026-11-20T12:01:00Z",
    finished_at: "2026-11-20T12:01:05Z",
    automatic: true,
    ...overrides,
  };
}

function finished(id: string, candidateId: string): Export {
  const candidate = CANDIDATES.find((c) => c.candidate_id === candidateId)!;
  return {
    export_id: id,
    job_id: "job_1",
    candidate_id: candidateId,
    video_id: "9000000001",
    start_s: candidate.start_s,
    end_s: candidate.end_s,
    layout: "center_crop",
    captions: false,
    state: "done",
    progress: null,
    error: null,
    download_url: `/api/v1/exports/${id}/file`,
    created_at: "2026-11-20T12:01:00Z",
    started_at: "2026-11-20T12:01:01Z",
    updated_at: "2026-11-20T12:01:05Z",
    finished_at: "2026-11-20T12:01:05Z",
  };
}

describe("ResultsScreen after the stream's video was deleted", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("shows the finished clips the server still has", async () => {
    startAt("/jobs/job_1/results");
    api.getJob.mockResolvedValue(makeJob());
    api.getHealth.mockResolvedValue({
      status: "ok",
      schema_version: "1.2",
      job_runner: "pipeline",
      captions_available: true,
    });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockImplementation(async (_job: string, id: string) =>
      missingMedia(id),
    );
    // Newest first: a version made in the editor, then the job's own clips; the third one's
    // file is gone.
    const exports = [
      made("exp_edited", "c001", { automatic: false }),
      made("exp_1", "c001"),
      made("exp_2", "c002"),
      made("exp_3", "c003", { file_available: false, download_url: null }),
    ];
    api.getJobStatuses.mockResolvedValue([makeSummary({ exports })]);
    api.getExport.mockImplementation(async (id: string) =>
      finished(id, exports.find((r) => r.render_id === id)!.candidate_id!),
    );

    render(<ResultsScreen />);

    await screen.findByText(/2 ready/, undefined, { timeout: 5000 });
    expect(new Set(api.getExport.mock.calls.map(([id]) => id))).toEqual(
      new Set(["exp_1", "exp_2"]),
    );
    expect(api.createExport).not.toHaveBeenCalled();
  });
});
