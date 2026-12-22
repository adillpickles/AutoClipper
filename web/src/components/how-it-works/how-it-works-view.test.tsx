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
        "AutoClipper finds where chat and voice spike together.",
      ),
    ).toBeTruthy();
    expect(screen.getByTestId("hero-visual")).toBeTruthy();
    expect(mockState.getResult).toHaveBeenCalledWith("job_a");
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Cut into 26 ten-second pieces.",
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
      "Higher when chat and voice jump above usual.",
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
      "Random",
      "Chat + loudness + rulesFallbackLower scores at edges, silence and greetings",
      "The model beforeLearned from 4 big streamers",
      "The model nowIn the appLearned from 36 big and small streamers",
    ]);
    expect(
      rows.map((r) =>
        within(r)
          .getAllByRole("cell")
          .map((c) => c.textContent),
      ),
    ).toEqual([
      ["6%", "6%"],
      ["25%", "18%"],
      ["28%", "14%"],
      ["34%", "26%"],
    ]);
    expect(screen.getByTestId("score-formula").textContent).toBe(
      "score = chat z + loudness z",
    );
    // The fallback ranked this result, so the page says so and shows no model math.
    expect(screen.getByTestId("ranked-with").textContent).toBe(
      "This stream was ranked with chat + loudness (the app’s fallback).",
    );
    expect(screen.queryByTestId("model-math")).toBeNull();
    // The plot draws one range per row, named for screen readers.
    expect(
      within(screen.getByTestId("model-plot"))
        .getAllByRole("img")
        .map((el) => el.getAttribute("aria-label")),
    ).toContain("The model now: 34%, range 24–44%");
    // The test's outcome in words, with how sure it is.
    expect(screen.getByTestId("held-out").textContent).toContain(
      "The model beat the fallback on 6 of the 10 streamers and lost on 3.",
    );
    expect(
      within(screen.getByTestId("strongest-signals"))
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([
      "How many people are chatting",
      "Laughing in chat",
      "Typing in capitals",
      "Chat saying “clip”",
      "Quiet viewers speaking up",
    ]);
  });

  it("says how much of the stream a clip beat when today's model ranked it", async () => {
    const base = WS.scores.map((_, i) => (i === 7 ? 0.9948 : 0.3));
    const clips = WS.scores.map((_, i) => (i === 7 ? 0.1 : 0));
    const scores = base.map((s, i) => s + clips[i]);
    await renderWith({
      ...RESULT,
      display_score_is_model_rating: true,
      scorer: {
        kind: "trained_model",
        name: "view_ranker",
        run_id: "view-ranker-v1",
      },
      window_scores: {
        ...WS,
        scores,
        smoothed: scores,
        base_scores: base,
        clip_points: clips,
        rule_adjustments: [],
      },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /^Clip 1 at 0:47: how it was picked/,
      }),
    );
    const steps = screen.getByRole("region", { name: "How clip 1 was picked" });
    const score = within(steps).getByRole("group", { name: "Score 1.094" });
    expect(score.textContent).toContain("this beats 99.4% of the stream.");
    // Each part of the score explains itself when picked.
    fireEvent.click(
      within(score).getByRole("button", { name: "Viewer clips +0.100" }),
    );
    expect(score.textContent).toContain(
      "3 viewer clips here. The more people clip a moment, the more it adds.",
    );
    expect(score.textContent).not.toContain("99.4%");
    // Its number is its place on the stream's own scale.
    expect(steps.textContent).toContain("77 out of 100");
    expect(within(steps).getByTestId("stream-scale").textContent).toBe(
      "770: beats 9 in 10 pieces100: the best piece",
    );
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toContain(
      "from 81 chat and voice signals.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
    const math = screen.getByTestId("model-math").textContent ?? "";
    expect(math).toContain("tree₃₀₀");
    expect(math).toContain(
      "share of the stream’s pieces it beats, averaged over 5 models",
    );
    expect(math).toContain("clip 1 = 0.994");
    // The test mixed the rules in; it never ran them on top of this model.
    expect(math).toContain("mixing them in found fewer");
  });

  it("shows the first model's math on a stream it ranked", async () => {
    await renderWith({
      ...RESULT,
      scorer: {
        kind: "trained_model",
        name: "lightgbm_5seed",
        run_id: "lightgbm-v1",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
    expect(screen.getByTestId("ranked-with").textContent).toBe(
      "This stream was ranked with the trained model.",
    );
    const math = screen.getByTestId("model-math").textContent ?? "";
    expect(math).toContain("m = tree₁ + tree₂ + … + tree₂₀₀");
    expect(math).toContain("score = (m₁ + … + m₅) ÷ 5");
    expect(math).toMatch(/clip 1 = -?\d+\.\d\d/);
    // Not the fallback's sum of signals.
    expect(screen.queryByTestId("score-formula")).toBeNull();
    expect(screen.queryByTestId("walkthrough")).toBeNull();
  });

  it("explains a YouTube video ranked by Most replayed without the chat sum", async () => {
    const scores = WS.scores.map((_, i) => (i === 7 ? 0.62 : 0.02));
    await renderWith({
      ...RESULT,
      vod: { ...RESULT.vod, duration_s: 1200, video_id: "yt-dQw4w9WgXcQ" },
      scorer: { kind: "heuristic", name: "most_replayed", run_id: null },
      activity: { ...RESULT.activity!, chat: null },
      candidates: RESULT.candidates.map((c, i) => ({
        ...c,
        score: i === 0 ? 0.62 : 0.25,
      })),
      window_scores: { ...WS, scores, smoothed: scores },
    });
    fireEvent.keyDown(screen.getByTestId("hero-visual"), { key: "ArrowRight" });
    expect(screen.getByTestId("hero-readout").textContent).toBe(
      "Replayed 62% as much as the top part → clip 1",
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /^Clip 1 at 0:47: how it was picked/,
      }),
    );
    const steps = screen.getByRole("region", { name: "How clip 1 was picked" });
    expect(steps.textContent).toContain(
      "Replayed 62% as much as the top part.",
    );
    expect(steps.textContent).not.toMatch(/louder voice/i);
    expect(screen.getByRole("radio", { name: "Whole video" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    const chart = screen.getByTestId("example-chart");
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(screen.getByTestId("example-readout").textContent).toBe(
      "1:10–1:20 · score 0.62 of 1 · clip 1",
    );
    fireEvent.keyDown(chart, { key: "End" });
    expect(screen.getByTestId("example-readout").textContent).toMatch(
      /score 0\.02 of 1$/,
    );
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(
      screen.getByRole("list", { name: "Clips, best first" }).textContent,
    ).toContain("Replayed 62% as much as the top part");
    expect(
      screen.getByRole("list", { name: "Clips, best first" }).textContent,
    ).not.toMatch(/louder voice/i);
    fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
    expect(screen.getByTestId("ranked-with").textContent).toBe(
      "This video was ranked with YouTube’s Most replayed data.",
    );
    expect(screen.getByTestId("score-formula").textContent).toBe(
      "score = how often viewers replayed that part of the video",
    );
    expect(screen.queryByTestId("walkthrough")).toBeNull();
    expect(screen.queryByTestId("model-math")).toBeNull();
  });

  it("shows model scores with two decimals and no z-score wording", async () => {
    const scores = WS.scores.map((_, i) => (i === 7 ? 0.62 : 0.02));
    await renderWith({
      ...RESULT,
      scorer: {
        kind: "trained_model",
        name: "lightgbm_5seed",
        run_id: "lightgbm-v1",
      },
      candidates: RESULT.candidates.map((c, i) => ({
        ...c,
        score: i === 0 ? 0.62 : 0.02,
      })),
      window_scores: { ...WS, scores, smoothed: scores },
    });
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    const chart = screen.getByTestId("example-chart");
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(screen.getByTestId("example-readout").textContent).toBe(
      "1:10–1:20 · score 0.62 · clip 1",
    );
    fireEvent.keyDown(chart, { key: "End" });
    expect(screen.getByTestId("example-readout").textContent).toMatch(
      /score 0\.02$/,
    );
    expect(screen.getByTestId("example-readout").textContent).not.toMatch(
      /normal/i,
    );
  });

  it("matches z-score wording to the rounded score and avoids -0.0", async () => {
    const scores = WS.scores.map((s, i) =>
      i === 0 ? -0.98 : i === 1 ? -0.02 : s,
    );
    await renderWith({
      ...RESULT,
      scorer: { kind: "heuristic", name: "loudness", run_id: null },
      activity: { ...RESULT.activity!, chat: null },
      window_scores: { ...WS, scores, smoothed: scores },
    });
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    const chart = screen.getByTestId("example-chart");
    const seen: string[] = [];
    for (let i = 0; i < WS.scores.length; i += 1) {
      fireEvent.keyDown(chart, { key: "ArrowRight" });
      seen.push(screen.getByTestId("example-readout").textContent ?? "");
    }
    expect(seen).toContain(
      "0:00–0:10 · score -1.0, quieter than normal · clip 4",
    );
    expect(seen).toContain("0:10–0:20 · score 0.0, about normal");
    expect(seen.some((t) => t.includes("-0.0"))).toBe(false);
  });

  it("explains a viewer-clips-only result without claiming chat or audio scored it", async () => {
    await renderWith({
      ...RESULT,
      scorer: { kind: "heuristic", name: "no_signals", run_id: null },
      activity: null,
      window_scores: null,
      candidates: RESULT.candidates
        .slice(0, 2)
        .map((c) => ({ ...c, source: "viewer_clips" as const, score: 0 })),
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /^Clip 2 at 2:10: how it was picked/,
      }),
    );
    const steps = screen.getByRole("region", { name: "How clip 2 was picked" });
    expect(steps.textContent).toContain("listed in stream order");
    expect(steps.textContent).not.toContain("scored higher");
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "No chat or audio was available, so pieces weren’t scored.",
    );
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("pick-why").textContent).toContain(
      "Listed in stream order",
    );
    fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
    expect(screen.getByTestId("ranked-with").textContent).toBe(
      "This stream was ranked with viewer clips alone (no chat or audio).",
    );
    expect(screen.getByTestId("score-formula").textContent).toContain(
      "No signal scores",
    );
  });

  it("renders charts and markers visible immediately when reduced motion is preferred", async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      await renderWith(RESULT);
      expect(screen.getByTestId("hero-plot").style.clipPath).toBe("inset(0px)");
      fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
      const group = screen
        .getByTestId("example-plot")
        .querySelector("svg g[style]") as SVGGElement;
      expect(group.style.transform).toBe("scaleY(1)");
    } finally {
      window.matchMedia = original;
    }
  });

  it("follows a new ?job= parameter after Change stream was used", async () => {
    mockState.search = new URLSearchParams("job=job_a");
    mockState.listJobs.mockResolvedValue(
      page([
        job("job_a"),
        job("job_b", { broadcaster_display_name: "Other" }),
        job("job_c"),
      ]),
    );
    mockState.getResult.mockResolvedValue(RESULT);
    const { rerender } = render(<HowItWorksView />);
    await flush();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /Change stream/ }));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /Other/ }),
    );
    await flush();
    expect(mockState.getResult).toHaveBeenLastCalledWith("job_b");
    // Simulate navigating externally to ?job=job_c while mounted.
    mockState.search = new URLSearchParams("job=job_c");
    rerender(<HowItWorksView />);
    await flush();
    await flush();
    expect(mockState.getResult).toHaveBeenLastCalledWith("job_c");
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
      "Higher when the voice gets louder than usual.",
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
      "Cut into 14 ten-second pieces.",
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

  describe("with the numbers each score was made from", () => {
    // The fixture's scores, explained: chat z = score − 0.5 and voice z = 0.5 everywhere, so
    // each base score is their sum. Clip 1's piece (window 7) was lowered by the stream-start
    // rule; window 16 is a peak dropped for sitting within a minute of clip 2.
    const MEDIAN = -0.86;
    const FINAL_7 = WS.scores[7];
    const BASE_7 = MEDIAN + (FINAL_7 - MEDIAN) / 0.5;
    const base = WS.scores.map((s, i) => (i === 7 ? BASE_7 : s));
    const WALK: AnalysisResult = {
      ...RESULT,
      window_scores: {
        ...WS,
        peak_indices: [0, 7, 15, 16, 22],
        kept_peak_indices: [0, 7, 15, 22],
        base_scores: base,
        rules_median: MEDIAN,
        rule_adjustments: [
          { window_index: 7, flags: ["stream_start"], factor: 0.5 },
        ],
        signals: {
          chat_rate: base.map((b) => 1 + (b - 0.5) * 0.5),
          chat_z: base.map((b) => b - 0.5),
          chat_mean: 1,
          chat_std: 0.5,
          loudness: base.map(() => 0.11),
          loudness_z: base.map(() => 0.5),
          loudness_mean: 0.1,
          loudness_std: 0.02,
        },
      },
    };

    it("opens clip 1's steps under the picture, with its real numbers", async () => {
      await renderWith(WALK);
      expect(screen.queryByTestId("clip-explainer")).toBeNull();
      fireEvent.click(
        screen.getByRole("button", {
          name: /^Clip 1 at 0:47: how it was picked/,
        }),
      );
      const steps = screen.getByRole("region", {
        name: "How clip 1 was picked",
      });
      const text = steps.textContent ?? "";
      expect(text).toContain("Peak 1:10 vs the stream");
      // Readings → points → score, in one picture.
      const pts = within(steps).getByTestId("score-points").textContent;
      const chatPts = (BASE_7 - 0.5).toFixed(2);
      expect(pts).toBe(
        `Chat 4.5/s vs usual 1.0/s → +${chatPts}` +
          "Voice 1 dB louder than usual → +0.50" +
          "Score" +
          `chat +${chatPts} + voice +0.50 = ${BASE_7.toFixed(2)}` +
          "1 point = a typical swing above usual",
      );
      // The sum under the Score bar, in the bars' colors.
      const sum = within(steps).getByTestId("score-sum");
      expect(sum.querySelector(".text-signal")?.textContent).toBe(
        `chat +${chatPts}`,
      );
      expect(sum.querySelector(".text-loudness")?.textContent).toBe(
        "voice +0.50",
      );
      expect(text.split("4.5/s").length - 1).toBe(1);
      expect(text).not.toMatch(/−\d+ dB/);
      expect(text).toContain(
        `Near the stream’s start: kept half its lift, ${BASE_7.toFixed(2)} → 3.28.`,
      );
      expect(text).toContain("Viewers clipped it too.");
      expect(text).toContain("#1: highest score");
      expect(text).not.toContain("not by time");
      expect(text).not.toContain("add up");

      // Another clip swaps the steps; closing hides them.
      fireEvent.click(
        screen.getByRole("button", {
          name: /^Clip 2 at 2:10: how it was picked/,
        }),
      );
      const second = screen.getByRole("region", {
        name: "How clip 2 was picked",
      });
      // Only the rules that touched it: clip 2 wasn't lowered.
      expect(second.textContent).not.toContain("lift");
      expect(second.textContent).toContain("#2: 1 scored higher");
      fireEvent.click(screen.getByRole("button", { name: "Close the steps" }));
      expect(screen.queryByTestId("clip-explainer")).toBeNull();
    });

    it("splits the fallback's 0 to 100 number into its grades", async () => {
      await renderWith(WALK);
      fireEvent.click(
        screen.getByRole("button", {
          name: /^Clip 1 at 0:47: how it was picked/,
        }),
      );
      const parts = screen.getByRole("group", {
        name: "How much each grade counts",
      });
      expect(
        within(parts)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Chat A 45%", "Audio A 30%", "Viewer clips B 25%"]);
      fireEvent.click(within(parts).getByRole("button", { name: /^Audio A/ }));
      expect(parts.textContent).toContain("The loudest moment of the stream");
      expect(screen.queryByTestId("stream-scale")).toBeNull();
    });

    it("shows what viewer clips added to a clip's score", async () => {
      await renderWith({
        ...WALK,
        window_scores: {
          ...WALK.window_scores!,
          clip_points: WS.scores.map((_, i) => (i === 7 ? 1.25 : 0)),
        },
      });
      fireEvent.click(
        screen.getByRole("button", {
          name: /^Clip 1 at 0:47: how it was picked/,
        }),
      );
      const before = (FINAL_7 - 1.25).toFixed(2);
      const steps = screen.getByRole("region", {
        name: "How clip 1 was picked",
      });
      expect(steps.textContent).toContain(
        `Viewers clipped it: ${before} → ${FINAL_7.toFixed(2)}.`,
      );
      fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
      expect(screen.getByTestId("stage-line").textContent).toBe(
        "Higher when chat and voice jump above usual. Moments viewers clipped score higher.",
      );
      fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
      expect(screen.getByTestId("ranked-with").textContent).toContain(
        "and viewer clips.",
      );
      expect(screen.getByTestId("walkthrough").textContent).toContain(
        `${before} + 1.25 = ${FINAL_7.toFixed(2)}`,
      );
    });

    it("gives every clip line the same chat and voice numbers as its steps", async () => {
      await renderWith(WALK);
      // Clip 1's peak: 4.5/s against the stream's 1.0/s, voice z 0.5.
      fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
      const list = screen.getByRole("list", { name: "Clips, best first" });
      expect(list.textContent).toContain("Chat 4.5× faster, louder voice");
    });

    it("keeps only the open clip's tile selected after a hover", async () => {
      await renderWith(WALK);
      const tile = (n: number) =>
        screen.getByRole("button", {
          name: new RegExp(`^Clip ${n} at .*: how it was picked`),
        });
      fireEvent.click(tile(1));
      // The pointer passes over clip 4 on its way out.
      fireEvent.pointerEnter(tile(4));
      expect(tile(4).getAttribute("data-selected")).toBeNull();
      fireEvent.pointerLeave(tile(4));
      const selected = screen
        .getAllByRole("button", { name: /^Clip \d+ at .*: how it was picked/ })
        .filter((b) => b.getAttribute("data-selected") === "true");
      expect(selected).toEqual([tile(1)]);
      expect(tile(1).getAttribute("aria-expanded")).toBe("true");
      expect(tile(4).className).not.toContain("border-accent");
      // The readout goes back to the open clip too.
      expect(screen.getByTestId("hero-readout").textContent).toContain(
        "clip 1",
      );
    });

    it("opens the steps from the keyboard", async () => {
      await renderWith(WALK);
      const hero = screen.getByTestId("hero-visual");
      fireEvent.keyDown(hero, { key: "ArrowRight" });
      fireEvent.keyDown(hero, { key: "Enter" });
      expect(
        screen.getByRole("region", { name: "How clip 1 was picked" }),
      ).toBeTruthy();
    });

    it("shows how a piece got its score, and why the picks won", async () => {
      await renderWith(WALK);
      fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
      const formula = screen.getByTestId("piece-formula");
      expect(formula.textContent).toContain("1:10–1:20");
      expect(formula.textContent).toContain(
        "Lowered to 3.28: near the stream’s start.",
      );
      // Pointing at another piece explains that one.
      fireEvent.keyDown(screen.getByTestId("example-chart"), {
        key: "ArrowRight",
      });
      fireEvent.keyDown(screen.getByTestId("example-chart"), {
        key: "ArrowRight",
      });
      expect(screen.getByTestId("piece-formula").textContent).toContain(
        "2:30–2:40",
      );

      fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
      const why = screen.getByTestId("pick-why");
      expect(why.textContent).toContain("Ranked by score, not time.");
      expect(why.textContent).toContain(
        "Skipped 2:40 (1.08): too close to clip 2.",
      );
      expect(screen.getAllByTestId("skipped-peak")).toHaveLength(1);
    });

    it("walks clip 1's piece end to end under the hood", async () => {
      await renderWith(WALK);
      fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
      const walk = screen.getByTestId("walkthrough");
      const text = walk.textContent ?? "";
      const chatZ = (BASE_7 - 0.5).toFixed(2);
      expect(text).toContain(
        `chat (${(1 + (BASE_7 - 0.5) * 0.5).toFixed(2)} − 1.00) ÷ 0.50 = +${chatZ}`,
      );
      expect(text).toContain("voice (0.110 − 0.100) ÷ 0.020 = +0.50");
      expect(text).not.toMatch(/dB/);
      expect(text).toContain(`${chatZ} + 0.50 = ${BASE_7.toFixed(2)}`);
      expect(text).toContain(
        `(−0.86) + 0.50 × (${BASE_7.toFixed(2)} − (−0.86)) = 3.28`,
      );
      // The math view, not the clip steps again in words.
      expect(text).not.toContain("kept half");
      expect(text).not.toContain("Rank");
      expect(screen.getByTestId("quiet-chat").textContent).toBe(
        "Quiet chat: the same streams with only 1 in 20 chatters left.",
      );
      expect(document.body.textContent).not.toContain("matters most");
      expect(screen.getByTestId("held-out").textContent).toBe(
        "The model beat the fallback on 6 of the 10 streamers and lost on 3. That’s a small test, so the real gap could be smaller, or none.",
      );
    });

    it("keeps older results to what they saved", async () => {
      await renderWith({ ...RESULT, window_scores: null });
      fireEvent.click(
        screen.getByRole("button", {
          name: /^Clip 1 at 0:47: how it was picked/,
        }),
      );
      const text =
        screen.getByRole("region", { name: "How clip 1 was picked" })
          .textContent ?? "";
      expect(text).toContain("It scored 3.28.");
      expect(text).not.toContain("spread");
      expect(text).toContain("At 0:47");
      expect(text).toContain("#1: highest score");
      fireEvent.click(screen.getByRole("button", { name: "Under the hood" }));
      expect(screen.queryByTestId("walkthrough")).toBeNull();
    });
  });
});
