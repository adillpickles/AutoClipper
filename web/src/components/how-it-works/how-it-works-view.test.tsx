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
import exampleResult from "@/lib/api/fixtures/result-example.json";
import type { AnalysisResult, JobSummary } from "@/lib/api/types";

const EXAMPLE = exampleResult as unknown as AnalysisResult;

const SECOND_RESULT: AnalysisResult = {
  ...EXAMPLE,
  vod: {
    ...EXAMPLE.vod,
    video_id: "2941757172",
    title: "HAPPY THANKSGIVING STREAM",
    broadcaster_display_name: "Jynxzi",
    duration_s: 7873,
  },
  scorer: { kind: "heuristic", name: "chat_loudness", run_id: null },
  n_windows: 88,
  analysis_range: { start_s: 1702, end_s: 2590 },
  candidates: EXAMPLE.candidates.map((c) => ({
    ...c,
    start_s: c.start_s + 1800,
    end_s: c.end_s + 1800,
  })),
};

function makeJobSummary(
  jobId: string,
  overrides: Partial<JobSummary> = {},
): JobSummary {
  return {
    job_id: jobId,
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
    export_count: 3,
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
    ...overrides,
  };
}

const mockState = vi.hoisted(() => ({
  search: new URLSearchParams(),
  listJobs: vi.fn(),
  getResult: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockState.search,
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
      getResult: mockState.getResult,
    }),
  };
});

const flush = () => act(async () => undefined);

beforeEach(() => {
  mockState.search = new URLSearchParams();
  mockState.listJobs.mockReset();
  mockState.getResult.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("HowItWorksView", () => {
  it("handles 'no finished analysis yet' cleanly while still showing math and results", async () => {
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
    const analyzeLink = screen.getByRole("link", { name: "Analyze a VOD" });
    expect(analyzeLink.getAttribute("href")).toBe("/");

    // The math section and frozen dataset v1 results remain visible even with no analyses.
    expect(
      screen.getByRole("heading", { name: "The math, in plain words" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: "Validation results (Dataset v1, Fold 0)",
      }),
    ).toBeTruthy();
    expect(screen.getByTestId("results-interval-chart")).toBeTruthy();
    expect(screen.getByTestId("coming-next-slots")).toBeTruthy();
  });

  it("walks a finished analysis through all 4 steps, highlights top clips, and links to results", async () => {
    const job1 = makeJobSummary("job_1");
    const job2 = makeJobSummary("job_2", {
      video_id: "2941757172",
      broadcaster_display_name: "Jynxzi",
      title: "HAPPY THANKSGIVING STREAM",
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
      items: [job1, job2],
      total: 2,
      limit: 25,
      offset: 0,
      has_more: false,
      next_cursor: null,
    });
    mockState.getResult.mockImplementation(async (id: string) =>
      id === "job_2" ? SECOND_RESULT : EXAMPLE,
    );

    render(<HowItWorksView />);
    await flush();

    // Defaults to the newest finished analysis (job_1).
    expect(mockState.getResult).toHaveBeenCalledWith("job_1");

    // Step 1: 12 zoomed 10-second windows.
    expect(screen.getAllByTestId("window-cell")).toHaveLength(12);
    // Step 2: real signals curve + viewer clip markers (c001 and c003).
    expect(screen.getByTestId("signals-curve-chart")).toBeTruthy();
    expect(screen.getAllByTestId("viewer-clip-marker")).toHaveLength(2);
    // Step 3: combined z-score curve with kept peaks.
    expect(screen.getByTestId("score-curve-chart")).toBeTruthy();
    expect(screen.getAllByTestId("kept-peak").length).toBeGreaterThan(0);
    // Step 4: top-10 markers & cards deep-linking into Results (?clip=).
    const marker1 = screen.getByTestId("top10-marker-1");
    expect(marker1.getAttribute("href")).toBe("/jobs/job_1/results?clip=c001");
    const card2 = screen.getByTestId("top10-card-2");
    expect(card2.getAttribute("href")).toBe("/jobs/job_1/results?clip=c002");

    // Switching to another finished analysis via the picker reloads the walkthrough.
    const select = screen.getByLabelText(/Finished analysis to explain/i);
    fireEvent.change(select, { target: { value: "job_2" } });
    await flush();

    expect(mockState.getResult).toHaveBeenCalledWith("job_2");
    expect(screen.getByText(/Analyzed 28:22–43:10/)).toBeTruthy();
    // Ranged analysis exposes the Analyzed range / Whole stream toggle.
    const chartSpan = screen.getByRole("radiogroup", { name: "Chart span" });
    expect(
      within(chartSpan).getByRole("radio", { name: "Analyzed range" }),
    ).toBeTruthy();
    expect(
      within(chartSpan).getByRole("radio", { name: "Whole stream" }),
    ).toBeTruthy();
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
