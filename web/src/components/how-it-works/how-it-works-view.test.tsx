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
import { HERO_PLOT_MIN_PX } from "@/components/how-it-works/hero-visual";
import { PLOT_MIN_PX } from "@/components/how-it-works/stream-example";
import type { AnalysisResult, JobSummary } from "@/lib/api/types";
import synthetic from "@/test/how-it-works-synthetic-result.json";

const RESULT = synthetic as unknown as AnalysisResult;

function job(jobId: string, overrides: Partial<JobSummary> = {}): JobSummary {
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
    export_count: 0,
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

function page(items: JobSummary[], hasMore = false) {
  return {
    items,
    total: items.length,
    limit: 25,
    offset: 0,
    has_more: hasMore,
    next_cursor: hasMore ? "cursor-1" : null,
  };
}

const mockState = vi.hoisted(() => ({
  search: new URLSearchParams(),
  replace: vi.fn(),
  listJobs: vi.fn(),
  getResult: vi.fn(),
  mock: false,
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
    isMockMode: () => mockState.mock,
    getApiClient: () => ({
      listJobs: mockState.listJobs,
      getResult: mockState.getResult,
    }),
  };
});

const flush = () => act(async () => undefined);

async function renderWith(
  result: AnalysisResult | Error,
  jobs = [job("job_a")],
) {
  mockState.listJobs.mockResolvedValue(page(jobs));
  if (result instanceof Error) mockState.getResult.mockRejectedValue(result);
  else mockState.getResult.mockResolvedValue(result);
  render(<HowItWorksView />);
  await flush();
  await flush();
}

beforeEach(() => {
  mockState.search = new URLSearchParams();
  mockState.mock = false;
  mockState.replace.mockReset();
  mockState.listJobs.mockReset();
  mockState.getResult.mockReset();
});

afterEach(() => {
  cleanup();
});

const WS = RESULT.window_scores!;

/** A part of the demo VOD, 1:10:05–1:12:39, ranked with saved scores: 14 pieces from 1:10:10. */
const RANGED: AnalysisResult = {
  ...RESULT,
  vod: { ...RESULT.vod, duration_s: 7873 },
  analysis_range: { start_s: 4205, end_s: 4359 },
  n_windows: 14,
  window_scores: {
    ...WS,
    start_s: 4210,
    scores: WS.scores.slice(0, 14),
    smoothed: WS.smoothed.slice(0, 14),
    peak_indices: [7],
    kept_peak_indices: [7],
    candidate_peaks: [{ candidate_id: "c001", window_index: 7 }],
  },
  activity: null,
  candidates: [{ ...RESULT.candidates[0], start_s: 4262, end_s: 4300 }],
};

describe("HowItWorksView", () => {
  it("opens on one sentence, the picture and the newest stream", async () => {
    await renderWith(RESULT);
    expect(
      screen.getByRole("heading", { level: 1, name: "How it works" }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "AutoClipper watches the chat and the streamer’s voice and finds where both spike.",
      ),
    ).toBeTruthy();
    expect(screen.getByTestId("hero-visual")).toBeTruthy();
    expect(mockState.getResult).toHaveBeenCalledWith("job_a");
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Cut into 26 pieces, 10 seconds each.",
    );
    // A short stream has no zoom toggle.
    expect(screen.queryByRole("radio", { name: "Whole stream" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Open results" }).getAttribute("href"),
    ).toBe("/jobs/job_a/results");
  });

  it("walks the three stages", async () => {
    await renderWith(RESULT);
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Each piece scores how far chat and voice jump above normal.",
    );
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "The 4 highest peaks, at least a minute apart, become clips.",
    );
    const clips = within(
      screen.getByRole("list", { name: "Clips, best first" }),
    );
    const links = clips.getAllByRole("link");
    expect(links).toHaveLength(4);
    expect(links[0].getAttribute("href")).toBe("/jobs/job_a/results?clip=c001");
    expect(links[0].textContent).toContain("Loud audio & laughing chat");
  });

  it("steps through pieces by score with the keyboard", async () => {
    await renderWith(RESULT);
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    const chart = screen.getByTestId("example-chart");
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    // The highest saved score is window 7, [1:10, 1:20), 3.28.
    expect(screen.getByTestId("example-readout").textContent).toBe(
      "1:10–1:20 · score 3.3, far above normal · clip 1",
    );
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(screen.getByTestId("example-readout").textContent).toContain(
      "2:30–2:40 · score 3.1",
    );
  });

  it("steps through clips by rank in the pick stage", async () => {
    await renderWith(RESULT);
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    fireEvent.keyDown(screen.getByTestId("example-chart"), {
      key: "ArrowRight",
    });
    expect(screen.getByTestId("example-readout").textContent).toMatch(
      /^Clip 1 · 0:47 · Chat 20× faster/,
    );
  });

  it("keeps the math and the model table collapsed until asked", async () => {
    await renderWith(RESULT);
    const toggle = screen.getByRole("button", { name: "Under the hood" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.getByTestId("model-table").closest("[hidden]"),
    ).not.toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const table = screen.getByTestId("model-table");
    expect(table.closest("[hidden]")).toBeNull();
    const rows = within(table).getAllByRole("row").slice(1);
    expect(
      rows.map((r) => within(r).getByRole("rowheader").textContent),
    ).toEqual([
      "RandomPicks pieces at random",
      "Chat onlyChat z",
      "Loudness onlyLoudness z",
      "Chat + loudnessThe app builds on thisChat z + loudness z",
      "Logistic regression39 signals, learned weights",
      "LightGBM39 signals, decision trees",
    ]);
    expect(
      rows.map((r) =>
        within(r)
          .getAllByRole("cell")
          .map((c) => c.textContent),
      ),
    ).toEqual([
      ["81%", "13%"],
      ["76%", "19%"],
      ["86%", "14%"],
      ["84%", "20%"],
      ["86%", "36%"],
      ["89%", "27%"],
    ]);
    expect(
      screen.getByText(
        "Five streams from one streamer. The trained models edge ahead, but not clearly yet.",
      ),
    ).toBeTruthy();
    expect(screen.getByTestId("score-formula").textContent).toBe(
      "score = chat z + loudness z",
    );
    expect(
      screen.getByText(
        "The app uses chat + loudness plus its ranking rules. A trained model is next.",
      ),
    ).toBeTruthy();
  });

  it("shows no issue numbers, experiment names or file paths", async () => {
    await renderWith(RESULT);
    fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(
      /#\d{2,}|exp-\d|\.py\b|\.yaml\b|src\/|configs\/|illustration/i,
    );
  });

  it("explains a stream without saved scores from its clips", async () => {
    await renderWith({ ...RESULT, window_scores: null });
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Each piece is scored from chat speed and voice loudness.",
    );
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getAllByRole("link", { name: /Clip \d/ })).toHaveLength(4);
    // Without saved peaks, only the clips are known: no spacing promise, no spacing bands.
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "The 4 best moments become clips.",
    );
    expect(screen.queryAllByTestId("spacing-band")).toHaveLength(0);
  });

  it("draws a spacing band around each saved score peak", async () => {
    await renderWith(RESULT);
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getAllByTestId("spacing-band")).toHaveLength(4);
  });

  it("says only the voice scored an audio-only result", async () => {
    const audioOnly: AnalysisResult = {
      ...RESULT,
      scorer: { kind: "heuristic", name: "loudness", run_id: null },
      activity: { ...RESULT.activity!, chat: null },
    };
    await renderWith(audioOnly);
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Each piece scores how far the voice gets louder than normal.",
    );
    cleanup();
    await renderWith({ ...audioOnly, window_scores: null });
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Each piece is scored from voice loudness.",
    );
  });

  it("says so when nothing stood out", async () => {
    await renderWith({ ...RESULT, candidates: [], window_scores: null });
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Nothing stood out enough to make a clip.",
    );
    expect(
      screen.queryByRole("list", { name: "Clips, best first" }),
    ).toBeNull();
  });

  it("shows the empty state without mentioning mock mode on a real backend", async () => {
    await renderWith(RESULT, []);
    expect(screen.getByText("No finished analysis yet")).toBeTruthy();
    expect(
      screen.getByText("Analyze a VOD to see it explained here."),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/mock/i);
    expect(mockState.getResult).not.toHaveBeenCalled();
    // The picture and the math still explain the idea.
    expect(screen.getByTestId("hero-visual")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Under the hood" })).toBeTruthy();
  });

  it("mentions a mock analysis only in mock mode", async () => {
    mockState.mock = true;
    await renderWith(RESULT, []);
    expect(
      screen.getByText(
        "Analyze a VOD, or run a mock analysis, to see it here.",
      ),
    ).toBeTruthy();
  });

  it("offers other streams and loads the chosen one", async () => {
    await renderWith(RESULT, [
      job("job_a"),
      job("job_b", { broadcaster_display_name: "Other" }),
    ]);
    fireEvent.click(screen.getByRole("button", { name: /Change stream/ }));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /Other/ }),
    );
    expect(mockState.replace).toHaveBeenCalledWith("/how-it-works?job=job_b", {
      scroll: false,
    });
    await flush();
    expect(mockState.getResult).toHaveBeenLastCalledWith("job_b");
  });

  it("opens the stream in ?job=", async () => {
    mockState.search = new URLSearchParams("job=job_z");
    await renderWith(RESULT);
    expect(mockState.getResult).toHaveBeenCalledWith("job_z");
    expect(mockState.getResult).not.toHaveBeenCalledWith("job_a");
  });

  it("shows an error with a retry when the analysis can't load", async () => {
    await renderWith(new Error("boom"));
    expect(screen.getByText("Couldn’t load this analysis")).toBeTruthy();
    mockState.getResult.mockResolvedValue(RESULT);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush();
    await flush();
    expect(screen.getByTestId("stage-line")).toBeTruthy();
  });
  it("numbers a ranged result's pieces from the part's first piece", async () => {
    await renderWith(RANGED);
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Cut into 14 pieces, 10 seconds each.",
    );
    fireEvent.keyDown(screen.getByTestId("example-chart"), { key: "Home" });
    expect(screen.getByTestId("example-readout").textContent).toBe(
      "Piece 1 of 14 · 1:10:10–1:10:20",
    );
    fireEvent.keyDown(screen.getByTestId("example-chart"), { key: "End" });
    expect(screen.getByTestId("example-readout").textContent).toBe(
      "Piece 14 of 14 · 1:12:20–1:12:30",
    );
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "The highest peak becomes a clip.",
    );
  });

  it("numbers an older ranged result without saved scores the same way", async () => {
    await renderWith({ ...RANGED, window_scores: null });
    fireEvent.keyDown(screen.getByTestId("example-chart"), { key: "Home" });
    expect(screen.getByTestId("example-readout").textContent).toBe(
      "Piece 1 of 14 · 1:10:10–1:10:20",
    );
  });

  it("draws only the voice in the picture when chat is missing", async () => {
    await renderWith({
      ...RESULT,
      activity: { ...RESULT.activity!, chat: null },
    });
    const hero = screen.getByTestId("hero-visual");
    expect(within(hero).queryByText("Chat speed")).toBeNull();
    expect(within(hero).getByText("Voice loudness")).toBeTruthy();
    fireEvent.keyDown(hero, { key: "ArrowRight" });
    const readout = screen.getByTestId("hero-readout").textContent ?? "";
    expect(readout).toMatch(/→ clip 1$/);
    expect(readout.toLowerCase()).not.toContain("chat");
  });

  it("shows no clip cards in the picture when nothing stood out", async () => {
    await renderWith({ ...RESULT, candidates: [] });
    expect(screen.queryByRole("list", { name: "Top clips" })).toBeNull();
    expect(screen.getByTestId("hero-readout").textContent).toBe(
      "Nothing stood out enough to make a clip.",
    );
  });

  it("keeps the spacing promise to score peaks and names moments viewers clipped", async () => {
    await renderWith({
      ...RESULT,
      candidates: RESULT.candidates.map((c) =>
        c.rank === 4 ? { ...c, source: "viewer_clips" as const } : c,
      ),
    });
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "The 3 highest peaks, at least a minute apart, and 1 moment viewers clipped.",
    );
    const clips = within(
      screen.getByRole("list", { name: "Clips, best first" }),
    );
    expect(clips.getAllByRole("link")[3].textContent).toContain(
      "Viewers clipped this",
    );
    expect(clips.getAllByRole("link")[0].textContent).not.toContain(
      "Viewers clipped this",
    );
  });

  it("gives stacked markers their own rows above a plot that keeps its height", async () => {
    // Ten clips within a few seconds of a two-hour stream: every marker lands on one spot and
    // stacks into its own row. The old fixed-height boxes left the plots 0 px tall.
    const first = RESULT.candidates[0];
    const dense: AnalysisResult = {
      ...RESULT,
      vod: { ...RESULT.vod, duration_s: 7873 },
      window_scores: null,
      candidates: Array.from({ length: 10 }, (_, i) => ({
        ...first,
        candidate_id: `c${String(i + 1).padStart(3, "0")}`,
        rank: i + 1,
        start_s: 1700 + i * 2,
        end_s: 1730 + i * 2,
      })),
    };
    await renderWith(dense);

    const px = (el: HTMLElement, prop: "height" | "minHeight") =>
      Number.parseFloat(el.style[prop]);
    // Hero: 10 rows of 24 px from 32 px down; the old box was 176 px (h-44) tall.
    const heroStrip = screen.getByTestId("hero-marker-strip");
    const heroPlot = screen.getByTestId("hero-plot");
    expect(px(heroStrip, "height")).toBe(32 + 9 * 24 + 12);
    expect(px(heroStrip, "height")).toBeGreaterThan(176 - HERO_PLOT_MIN_PX);
    expect(px(heroPlot, "minHeight")).toBe(HERO_PLOT_MIN_PX);
    expect(heroStrip.nextElementSibling).toBe(heroPlot);
    expect(heroPlot.parentElement!.className).toMatch(/\bflex-col\b/);
    expect(heroPlot.parentElement!.className).not.toMatch(/(^|\s)h-44\b/);

    // Pick: the same, below the stage's own marker rows.
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    fireEvent.click(screen.getByRole("radio", { name: "Whole stream" }));
    const strip = screen.getByTestId("example-marker-strip");
    const plot = screen.getByTestId("example-plot");
    expect(px(strip, "height")).toBe(10 * 24 + 6);
    expect(px(strip, "height")).toBeGreaterThan(192 - PLOT_MIN_PX);
    expect(px(plot, "minHeight")).toBe(PLOT_MIN_PX);
    expect(strip.nextElementSibling).toBe(plot);
    expect(plot.parentElement!.className).not.toMatch(/(^|\s)h-48\b/);
  });
});
