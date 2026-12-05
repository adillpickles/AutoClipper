// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { MouseEvent, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HowItWorksView } from "@/components/how-it-works/how-it-works-view";
import type { AnalysisResult, JobSummary } from "@/lib/api/types";
import backendSyntheticResult from "@/test/how-it-works-synthetic-result.json";

const BACKEND_SYNTHETIC = backendSyntheticResult as unknown as AnalysisResult;

const LEGACY_RESULT: AnalysisResult = {
  ...BACKEND_SYNTHETIC,
  vod: {
    ...BACKEND_SYNTHETIC.vod,
    video_id: "2941757172",
    title: "Legacy analysis without window_scores",
    broadcaster_display_name: "Jynxzi",
    duration_s: 7873,
  },
  n_windows: 88,
  analysis_range: { start_s: 1702, end_s: 2590 },
  window_scores: null,
  candidates: BACKEND_SYNTHETIC.candidates.map((c, idx) => ({
    ...c,
    start_s: 1800 + idx * 120,
    end_s: 1835 + idx * 120,
    display_score: undefined,
    grades: undefined,
    signal_strength: idx === 0 ? { chat_z: 2.4, audio_z: 1.5 } : null,
  })),
};

const NO_SIGNALS_RESULT: AnalysisResult = {
  schema_version: "1.1",
  generated_at: "2026-10-19T15:02:41Z",
  vod: {
    video_id: "9000000099",
    title: "Viewer clips only VOD",
    broadcaster_id: "9100000099",
    broadcaster_display_name: "clip_channel",
    duration_s: 600,
    created_at: "2026-10-12T18:00:00Z",
  },
  scorer: { kind: "heuristic", name: "no_signals", run_id: null },
  n_viewer_clips_total: 2,
  warnings: [
    { code: "chat_missing", message: "No chat replay." },
    { code: "audio_missing", message: "No audio." },
  ],
  n_windows: null,
  activity: null,
  window_scores: null,
  candidates: [
    {
      candidate_id: "c001",
      rank: 1,
      score: 0,
      start_s: 120,
      end_s: 150,
      source: "viewer_clips",
      n_viewer_clips: 2,
      top_signals: [],
      title: "Viewer-clipped moment",
      reason: "A few viewers clipped it",
    },
  ],
};

function makeJobSummary(
  jobId: string,
  overrides: Partial<JobSummary> = {},
): JobSummary {
  return {
    job_id: jobId,
    video_id: "9100000001",
    video_path: null,
    state: "done",
    progress: null,
    title: "synthetic stream: ranked grind",
    broadcaster_id: "9000000001",
    broadcaster_display_name: "User_001",
    duration_s: 256,
    thumbnail_url: null,
    candidate_count: 4,
    result_available: true,
    export_count: 4,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-12-04T12:00:00Z",
    started_at: "2026-12-04T12:00:01Z",
    updated_at: "2026-12-04T12:00:10Z",
    finished_at: "2026-12-04T12:00:10Z",
    options: {
      range_start_s: null,
      range_end_s: null,
      clip_length: "short",
      outputs: { clips: true, highlights: false },
      layout: "stacked",
      caption_style: "classic",
      captions: true,
    },
    ...overrides,
  };
}

const mockState = vi.hoisted(() => ({
  search: new URLSearchParams(),
  replace: vi.fn(),
  listJobs: vi.fn(),
  getJobStatuses: vi.fn(),
  getResult: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockState.search,
  useRouter: () => ({ replace: mockState.replace }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  } & Record<string, unknown>) => (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        event.preventDefault();
      }}
      {...rest}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({
      listJobs: mockState.listJobs,
      getJobStatuses: mockState.getJobStatuses,
      getResult: mockState.getResult,
    }),
  };
});

const flush = () => act(async () => undefined);

beforeEach(() => {
  mockState.search = new URLSearchParams();
  mockState.replace.mockReset();
  mockState.listJobs.mockReset();
  mockState.getJobStatuses.mockReset();
  mockState.getResult.mockReset();
  mockState.getJobStatuses.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("HowItWorksView", () => {
  it("handles 'no finished analysis yet' cleanly while keeping math and validation results visible", async () => {
    mockState.listJobs.mockResolvedValue({
      items: [],
      total: 0,
      limit: 25,
      offset: 0,
      has_more: false,
      next_cursor: null,
    });

    render(<HowItWorksView />);
    await flush();

    expect(screen.getByText("No finished analysis yet")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Analyze a VOD" }).getAttribute("href"),
    ).toBe("/");
    expect(
      screen.getByRole("heading", { name: "The math, in plain words" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: "Validation results (Dataset v1, Fold 0)",
      }),
    ).toBeTruthy();
    expect(screen.getByTestId("results-interval-chart")).toBeTruthy();
    expect(screen.getByText("Validation average precision*")).toBeTruthy();
    expect(screen.getByText("Held out by streamer")).toBeTruthy();
    expect(screen.queryByText("Zero leakage")).toBeNull();
  });

  it("renders real backend-produced window_scores, viewer moments, three-state rule badge, clip length, and Top 10 links", async () => {
    const job1 = makeJobSummary("job_syn");
    mockState.listJobs.mockResolvedValue({
      items: [job1],
      total: 1,
      limit: 25,
      offset: 0,
      has_more: false,
      next_cursor: null,
    });
    mockState.getResult.mockResolvedValue(BACKEND_SYNTHETIC);

    render(<HowItWorksView />);
    await flush();

    expect(mockState.getResult).toHaveBeenCalledWith("job_syn");
    // Step 1 shows 12 ten-second cells + separate true-resolution saved activity bins.
    expect(screen.getAllByTestId("window-cell")).toHaveLength(12);
    expect(screen.getByTestId("activity-bins-track")).toBeTruthy();
    // Step 2 markers show source merged viewer moments and hit-test exact displayed positions.
    const markers = screen.getAllByTestId("viewer-moment-marker");
    expect(markers.length).toBeGreaterThan(0);
    const sigHitArea = screen.getByTestId("signals-plot-hit-area");
    vi.spyOn(sigHitArea, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 311,
      height: 160,
      right: 311,
      bottom: 160,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.click(sigHitArea, {
      clientX: (parseFloat(markers[0].style.left) / 100) * 311,
      clientY: 40,
    });
    expect(screen.getByTestId("signals-marker-readout").textContent).toContain(
      "Viewer-clip moment #",
    );
    // Step 3 uses the real saved score curve (not the conceptual illustration) + explicit rule badge.
    expect(screen.getByTestId("score-curve-chart")).toBeTruthy();
    expect(screen.queryByTestId("score-illustration")).toBeNull();
    expect(screen.getAllByText("#192 rules: applied").length).toBeGreaterThan(
      0,
    );
    // Step 4 shows exact pipeline counts, job's Short (15–30 s) clip length, and Rank score label.
    expect(screen.getByText("26 ranked windows")).toBeTruthy();
    expect(screen.getByText("4 smoothed maxima")).toBeTruthy();
    expect(screen.getByText("4 snapped peak windows")).toBeTruthy();
    expect(screen.getByText("4 kept peaks")).toBeTruthy();
    expect(screen.getByText(/Target length: Short \(15–30 s\)/)).toBeTruthy();
    expect(screen.getByTestId("top10-card-1").getAttribute("href")).toBe(
      "/jobs/job_syn/results?clip=c001",
    );
    expect(screen.getByTestId("top10-card-1").textContent).toContain(
      "Rank score",
    );
  });

  it("shows a clearly labelled illustration, omits synthetic peak counts, and reports unknown rule provenance for legacy results", async () => {
    const legacyJob = makeJobSummary("job_legacy", {
      title: "Legacy analysis without window_scores",
      duration_s: 7873,
      options: {
        range_start_s: 1702,
        range_end_s: 2590,
        clip_length: "auto",
        outputs: { clips: true, highlights: false },
        layout: "stacked",
        caption_style: "classic",
        captions: true,
      },
    });
    mockState.listJobs.mockResolvedValue({
      items: [legacyJob],
      total: 1,
      limit: 25,
      offset: 0,
      has_more: false,
      next_cursor: null,
    });
    mockState.getResult.mockResolvedValue({
      ...LEGACY_RESULT,
      viewer_moments: null,
    });

    render(<HowItWorksView />);
    await flush();

    // Clearly labelled conceptual illustration instead of recomputed scores.
    expect(screen.getByTestId("score-illustration")).toBeTruthy();
    expect(screen.queryByTestId("score-curve-chart")).toBeNull();
    expect(screen.queryByText(/\d+ snapped peak windows/i)).toBeNull();
    expect(screen.queryByText(/\d+ kept peaks/i)).toBeNull();
    // Legacy composite result must NOT assume #192 rules ran.
    expect(screen.getAllByText("#192 rules: unknown").length).toBeGreaterThan(
      0,
    );
    // Fallback display score & grades explicitly labelled as estimates.
    expect(screen.getByText("Estimated display score")).toBeTruthy();
    expect(
      screen.getByText(/Estimated from saved signal_strength/),
    ).toBeTruthy();
    // Ranged analysis shows Analyzed range / Whole stream toggle.
    const chartSpan = screen.getByRole("radiogroup", { name: "Chart span" });
    expect(
      within(chartSpan).getByRole("radio", { name: "Analyzed range" }),
    ).toBeTruthy();
    expect(
      within(chartSpan).getByRole("radio", { name: "Whole stream" }),
    ).toBeTruthy();
  });

  it("explains the no_signals viewer-clips-only path honestly without claiming window scoring", async () => {
    const jobNoSig = makeJobSummary("job_nosig", {
      title: "Viewer clips only VOD",
    });
    mockState.listJobs.mockResolvedValue({
      items: [jobNoSig],
      total: 1,
      limit: 25,
      offset: 0,
      has_more: false,
      next_cursor: null,
    });
    mockState.getResult.mockResolvedValue(NO_SIGNALS_RESULT);

    render(<HowItWorksView />);
    await flush();

    expect(screen.getByText("No windows scored (no_signals)")).toBeTruthy();
    expect(
      screen.getByText("No window score curve for no_signals"),
    ).toBeTruthy();
    expect(screen.queryByTestId("window-cell")).toBeNull();
  });

  it("honors ?job= outside the first page, responds to query-only navigation, and paginates with Load more", async () => {
    const page1Job = makeJobSummary("job_page1", { title: "Newest job" });
    const page2Job = makeJobSummary("job_page2", { title: "Older page 2 job" });
    const deepJob = makeJobSummary("job_old_deep", {
      title: "Deep linked older job",
    });

    mockState.search = new URLSearchParams("job=job_old_deep");
    mockState.listJobs
      .mockResolvedValueOnce({
        items: [page1Job],
        total: 3,
        limit: 25,
        offset: 0,
        has_more: true,
        next_cursor: "cursor_2",
      })
      .mockResolvedValueOnce({
        items: [page2Job],
        total: 3,
        limit: 25,
        offset: 0,
        has_more: false,
        next_cursor: null,
      });
    mockState.getJobStatuses.mockResolvedValue([deepJob]);
    mockState.getResult.mockImplementation(async () => BACKEND_SYNTHETIC);

    const { rerender } = render(<HowItWorksView />);
    await flush();

    // Requested ?job= outside page 1 is loaded directly and never overwritten by page1Job.
    expect(mockState.getResult).toHaveBeenCalledWith("job_old_deep");
    expect(mockState.getJobStatuses).toHaveBeenCalledWith(["job_old_deep"]);
    expect(
      screen.getByText(/2 available loaded · more pages exist/i),
    ).toBeTruthy();

    // Load more follows next_cursor.
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await flush();
    expect(mockState.listJobs).toHaveBeenLastCalledWith({
      state: "done",
      limit: 25,
      before: "cursor_2",
    });
    expect(screen.getByText(/3 available loaded/i)).toBeTruthy();

    // Selecting a job in the picker syncs ?job= in the URL.
    fireEvent.change(screen.getByLabelText(/Finished analysis to explain/i), {
      target: { value: "job_page1" },
    });
    expect(mockState.replace).toHaveBeenCalledWith(
      "/how-it-works?job=job_page1",
      { scroll: false },
    );

    // Query-only navigation (?job=job_page2) switches immediately to the new job.
    mockState.search = new URLSearchParams("job=job_page2");
    rerender(<HowItWorksView />);
    await flush();
    expect(mockState.getResult).toHaveBeenCalledWith("job_page2");
  });

  it("auto-skips empty unavailable pages, keeps Load more reachable when pages remain, and shows a retryable error on later-page failures", async () => {
    const unavailable1 = makeJobSummary("job_missing_1", {
      result_available: false,
    });
    const page2Job = makeJobSummary("job_page2_ok", {
      title: "Available on page 2",
    });
    const page3Job = makeJobSummary("job_page3_ok", {
      title: "Available on page 3",
    });

    // Page 1 has ONLY unavailable results, with a cursor to page 2.
    mockState.listJobs
      .mockResolvedValueOnce({
        items: [unavailable1],
        total: 10,
        limit: 25,
        offset: 0,
        has_more: true,
        next_cursor: "cursor_2",
      })
      .mockResolvedValueOnce({
        items: [page2Job],
        total: 10,
        limit: 25,
        offset: 25,
        has_more: true,
        next_cursor: "cursor_3",
      })
      .mockRejectedValueOnce(new Error("Page 3 timed out"))
      .mockResolvedValueOnce({
        items: [page3Job],
        total: 10,
        limit: 25,
        offset: 50,
        has_more: false,
        next_cursor: null,
      });
    mockState.getResult.mockResolvedValue(BACKEND_SYNTHETIC);

    render(<HowItWorksView />);
    await flush();

    // Auto-skipped page 1 and loaded page 2 directly, reporting skipped count without using pre-filter total.
    expect(mockState.getResult).toHaveBeenCalledWith("job_page2_ok");
    expect(
      screen.getByText(
        /1 available loaded · 1 without saved results skipped · more pages exist/i,
      ),
    ).toBeTruthy();

    // Failed Load more gives visible retryable feedback while preserving loaded jobs.
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain(
      "Could not load more analyses:",
    );

    // Clicking Retry recovers and loads page 3.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByText(/2 available loaded · 1 without saved results skipped/i),
    ).toBeTruthy();
  });

  it("keeps Load more reachable instead of showing EmptyState when consecutive pages only contain unavailable results", async () => {
    const unavailable = (i: number) =>
      makeJobSummary(`job_unavail_${i}`, { result_available: false });
    for (let p = 1; p <= 5; p += 1) {
      mockState.listJobs.mockResolvedValueOnce({
        items: [unavailable(p)],
        total: 20,
        limit: 25,
        offset: (p - 1) * 25,
        has_more: true,
        next_cursor: `cursor_${p + 1}`,
      });
    }
    const found = makeJobSummary("job_page6_ok", { title: "Page 6 available" });
    mockState.listJobs.mockResolvedValueOnce({
      items: [found],
      total: 20,
      limit: 25,
      offset: 125,
      has_more: false,
      next_cursor: null,
    });
    mockState.getResult.mockResolvedValue(BACKEND_SYNTHETIC);

    render(<HowItWorksView />);
    await flush();

    // Must NOT show "No finished analysis yet" while a cursor still exists.
    expect(screen.queryByText("No finished analysis yet")).toBeNull();
    const loadMoreBtn = screen.getByRole("button", { name: "Load more" });
    expect(loadMoreBtn).toBeTruthy();

    fireEvent.click(loadMoreBtn);
    await flush();
    expect(mockState.getResult).toHaveBeenCalledWith("job_page6_ok");
  });

  it("shows an error state and retries when loading analyses fails", async () => {
    mockState.listJobs.mockRejectedValueOnce(new Error("Network down"));
    render(<HowItWorksView />);
    await flush();

    expect(screen.getByText("Could not load analyses")).toBeTruthy();
    mockState.listJobs.mockResolvedValueOnce({
      items: [],
      total: 0,
      limit: 25,
      offset: 0,
      has_more: false,
      next_cursor: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    expect(screen.getByText("No finished analysis yet")).toBeTruthy();
  });
});
