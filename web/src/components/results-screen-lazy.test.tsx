// @vitest-environment jsdom

// The timeline view and the highlights dialog load in their own chunks (#241). While a chunk
// loads the results show a placeholder, and a chunk that fails to load shows a retry instead of
// crashing the page (#254). The chunks are mocked with factories the test holds open or fails.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ResultsScreen } from "@/components/results-screen";
import { makeJob, makeSummary, startAt } from "@/test/results-page";
import type {
  AnalysisResult,
  CandidateMedia,
  CreateExportRequest,
  Export,
} from "@/lib/api/types";

/**
 * One lazily loaded chunk. The first import waits for `gate`; after that every load (each read
 * of the component, which is what the page's loader does) fails with a `ChunkLoadError` while
 * `fail` is set. The error comes from the export rather than the mock factory because Vitest
 * wraps errors thrown by a factory, and the page only offers a retry for real chunk errors.
 */
function chunkControl() {
  return {
    loads: 0,
    gate: Promise.withResolvers<void>(),
    fail: false,
  };
}

const chunks = vi.hoisted(() => ({
  timeline: null as ReturnType<typeof chunkControl> | null,
  highlights: null as ReturnType<typeof chunkControl> | null,
  /** What webpack and Turbopack throw when a chunk doesn't download. */
  loadError: (chunk: string) =>
    Object.assign(new Error(`Failed to load chunk ${chunk}`), {
      name: "ChunkLoadError",
    }),
}));

vi.mock("@/components/stream-timeline", async () => {
  await chunks.timeline!.gate.promise;
  return {
    get StreamTimeline() {
      const chunk = chunks.timeline!;
      chunk.loads += 1;
      if (chunk.fail) throw chunks.loadError("stream-timeline");
      return function StreamTimeline() {
        return <p>The timeline view</p>;
      };
    },
  };
});

vi.mock("@/components/highlights-dialog", async () => {
  await chunks.highlights!.gate.promise;
  return {
    get HighlightsDialog() {
      const chunk = chunks.highlights!;
      chunk.loads += 1;
      if (chunk.fail) throw chunks.loadError("highlights-dialog");
      return function HighlightsDialog() {
        return <p>The highlights dialog</p>;
      };
    },
  };
});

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
  getApiClient: () => api,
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
  candidates: [
    {
      candidate_id: "c001",
      rank: 1,
      score: 3,
      start_s: 30,
      end_s: 50,
      source: "discovered",
      n_viewer_clips: 0,
      top_signals: ["chat_msg_rate_z"],
    },
  ],
};

function media(candidateId: string): CandidateMedia {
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
      reason: null,
      message: null,
    },
    export: {
      status: "available",
      reason: null,
      message: null,
      min_start_s: 0,
      max_end_s: 360,
      max_duration_s: 90,
      layouts: ["center_crop"],
    },
  };
}

function doneExport(req: CreateExportRequest): Export {
  return {
    export_id: `exp_${req.candidate_id}`,
    job_id: req.job_id,
    candidate_id: req.candidate_id,
    video_id: "9000000001",
    start_s: req.start_s,
    end_s: req.end_s,
    layout: req.layout,
    captions: req.captions,
    state: "done",
    progress: null,
    error: null,
    download_url: "/mock-media/clip.mp4",
    created_at: "2026-11-20T12:01:00Z",
    started_at: "2026-11-20T12:01:01Z",
    updated_at: "2026-11-20T12:01:02Z",
    finished_at: "2026-11-20T12:01:05Z",
  };
}

async function showResults() {
  render(<ResultsScreen />);
  await screen.findByRole("radio", { name: "Timeline" });
}

// Vitest keeps a module once it has loaded, so each chunk is loaded by one test only, and the
// idle-time prefetch is switched off so it can't load a chunk behind a test's back.
describe("ResultsScreen lazy views", () => {
  beforeEach(() => {
    chunks.timeline = chunkControl();
    chunks.highlights = chunkControl();
    vi.stubGlobal("requestIdleCallback", () => 0);
    vi.stubGlobal("cancelIdleCallback", () => undefined);
    // The boundary logs what it caught; keep the test output quiet.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    startAt("/jobs/job_1/results");
    api.getJob.mockResolvedValue(makeJob());
    api.getJobStatuses.mockResolvedValue([makeSummary()]);
    api.getHealth.mockResolvedValue({
      status: "ok",
      schema_version: "1.1",
      job_runner: "pipeline",
      captions_available: true,
    });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockImplementation(async (_job: string, id: string) =>
      media(id),
    );
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: doneExport(req),
      created: true,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("shows a placeholder while the timeline loads, and a retry when it fails", async () => {
    const timeline = chunks.timeline!;
    await showResults();
    timeline.fail = true;
    fireEvent.click(screen.getByRole("radio", { name: "Timeline" }));

    // Placeholder: a skeleton, labelled for screen readers.
    expect(await screen.findByLabelText("Loading the timeline…")).toBeTruthy();

    // The chunk fails: an error with a retry, and the rest of the page is still there.
    timeline.gate.resolve();
    expect(
      await screen.findByRole("heading", {
        name: "Couldn't load the timeline",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Highlights video" }),
    ).toBeTruthy();

    // "Show the grid" goes back to the grid.
    fireEvent.click(screen.getByRole("button", { name: "Show the grid" }));
    expect(
      screen.getByRole("radio", { name: "Grid" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(screen.queryByText("Couldn't load the timeline")).toBeNull();

    // Back on the timeline it fails again; Try again loads the chunk afresh and it loads.
    fireEvent.click(screen.getByRole("radio", { name: "Timeline" }));
    await screen.findByRole("heading", { name: "Couldn't load the timeline" });
    const loadsBefore = timeline.loads;
    timeline.fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("The timeline view")).toBeTruthy();
    expect(timeline.loads).toBe(loadsBefore + 1);
    expect(screen.queryByText("Couldn't load the timeline")).toBeNull();

    // Once loaded, switching back to the timeline is instant: no placeholder flash.
    fireEvent.click(screen.getByRole("radio", { name: "Grid" }));
    fireEvent.click(screen.getByRole("radio", { name: "Timeline" }));
    expect(screen.getByText("The timeline view")).toBeTruthy();
    expect(screen.queryByLabelText("Loading the timeline…")).toBeNull();
    expect(timeline.loads).toBe(loadsBefore + 1);
  });

  it("shows a retry in a dialog when the highlights dialog can't load", async () => {
    const highlights = chunks.highlights!;
    await showResults();
    const open = screen.getByRole("button", { name: "Highlights video" });

    // While the chunk loads, the dialog's frame is already open: focus is trapped inside it and
    // Escape closes it.
    open.focus();
    fireEvent.click(open);
    const loading = screen.getByRole("dialog", { name: "Highlights video" });
    expect(within(loading).getByRole("status").textContent).toContain(
      "Loading the highlights video maker",
    );
    expect(loading.contains(document.activeElement)).toBe(true);
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(open);

    // The load that was under way fails after the dialog closed: nothing pops open.
    highlights.fail = true;
    await act(async () => {
      highlights.gate.resolve();
      await highlights.gate.promise;
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    // Opened again, the failed chunk is fetched afresh and fails again.
    const loadsBefore = highlights.loads;
    fireEvent.click(open);
    expect(
      await screen.findByRole("heading", {
        name: "Couldn't open the highlights video maker",
      }),
    ).toBeTruthy();
    expect(highlights.loads).toBe(loadsBefore + 1);
    expect(
      screen.getByRole("dialog", { name: "Highlights video" }),
    ).toBeTruthy();

    // Back to the results closes it.
    fireEvent.click(
      screen.getByRole("button", { name: "Back to the results" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    // Opened again, it fails again; Try again loads it.
    fireEvent.click(screen.getByRole("button", { name: "Highlights video" }));
    await screen.findByRole("heading", {
      name: "Couldn't open the highlights video maker",
    });
    highlights.fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("The highlights dialog")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
