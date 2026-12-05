// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ScoreCurveChart,
  SignalsCurveChart,
  TopTenCurveChart,
} from "@/components/how-it-works/stream-charts";
import type { AnalysisResult, Candidate } from "@/lib/api/types";
import { buildSavedScoreCurve, summarizeSignals } from "@/lib/how-it-works";
import backendSyntheticResult from "@/test/how-it-works-synthetic-result.json";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const BASE = backendSyntheticResult as unknown as AnalysisResult;

afterEach(cleanup);

describe("TopTenCurveChart", () => {
  it("skips rank pills without a free lane instead of overlapping them, and says so", () => {
    // Ten clips packed into the first minute of a 2-hour VOD: only three lanes fit.
    const top10: Candidate[] = Array.from({ length: 10 }, (_, i) => ({
      ...BASE.candidates[0],
      candidate_id: `c${String(i + 1).padStart(3, "0")}`,
      rank: i + 1,
      start_s: i * 4,
      end_s: i * 4 + 30,
    }));
    const result: AnalysisResult = {
      ...BASE,
      vod: { ...BASE.vod, duration_s: 7200 },
      candidates: top10,
      window_scores: null,
    };

    render(
      <TopTenCurveChart
        jobId="job_crowded"
        result={result}
        span={{ startS: 0, endS: 7200 }}
        rangeWindow={null}
        top10={top10}
        otherCandidates={[]}
        focusCandidateId="c001"
        onFocusCandidate={() => undefined}
      />,
    );

    const pills = screen.getAllByTestId(/^top10-marker-/);
    expect(pills).toHaveLength(3);
    expect(pills.map((p) => p.textContent)).toEqual(["1", "2", "3"]);
    // Pills near the left edge are clamped inside the track, never at 0%.
    for (const pill of pills) {
      expect(parseFloat(pill.style.left)).toBeGreaterThan(0);
    }
    expect(screen.getByText(/7 crowded rank pills are hidden/)).toBeTruthy();
  });
});

describe("SignalsCurveChart (first tap, role=img separation, viewer moments, compact controls)", () => {
  it("keeps controls outside role=img, selects on first tap (even after focus), and shows unmerged viewer moments", () => {
    const result: AnalysisResult = {
      ...BASE,
      viewer_moments: [
        ...(BASE.viewer_moments ?? []),
        { start_s: 10, end_s: 22, n_clips: 2 }, // overlaps no returned candidate if c004 starts after
      ],
      candidates: BASE.candidates.filter((c) => c.start_s > 30),
    };
    const span = { startS: 0, endS: result.vod.duration_s };
    const stats = summarizeSignals(result, span);

    render(
      <SignalsCurveChart
        result={result}
        span={span}
        rangeWindow={null}
        stats={stats}
      />,
    );

    // Zero interactive controls inside role="img".
    const image = screen.getByTestId("signals-curve-image");
    expect(image.getAttribute("role")).toBe("img");
    expect(within(image).queryAllByRole("button")).toHaveLength(0);
    expect(within(image).queryAllByRole("combobox")).toHaveLength(0);

    // Single hit-test overlay OUTSIDE role="img" hits exact displayed diamond position at 375 px.
    const hitArea = screen.getByTestId("signals-plot-hit-area");
    vi.spyOn(hitArea, "getBoundingClientRect").mockReturnValue({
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
    const markers = screen.getAllByTestId("viewer-moment-marker");
    expect(markers.length).toBeGreaterThan(0);
    const firstLeftPct = parseFloat(markers[0].style.left);
    fireEvent.click(hitArea, {
      clientX: (firstLeftPct / 100) * 311,
      clientY: 40,
    });
    const readout = screen.getByTestId("signals-marker-readout");
    expect(readout.textContent).toContain("Viewer-clip moment #");
    expect(readout.textContent).toContain(
      "Did not overlap any returned candidate",
    );

    // Keyboard / compact controls step through every marker cleanly.
    const nextBtn = screen.getByTestId("signals-marker-next");
    const prevBtn = screen.getByTestId("signals-marker-prev");
    const select = screen.getByTestId(
      "signals-marker-select",
    ) as HTMLSelectElement;
    expect(select.options.length).toBe(stats.viewerMoments.length + 1);
    fireEvent.click(nextBtn);
    expect(readout.textContent).toContain("Overlaps returned candidate");
    fireEvent.click(prevBtn);
    expect(readout.textContent).toContain("Did not overlap");
    fireEvent.click(screen.getByTestId("signals-marker-clear"));
    expect(readout.textContent).toContain("merged Twitch viewer-clip moment");
  });
});

describe("ScoreCurveChart (single hit test, role=img separation, crowded peaks, snapped vs smoothed maxima)", () => {
  it("hits exact suppressed dot coordinates, distinguishes smoothed maxima from snapped peaks, and explains tie suppression", () => {
    const curve = buildSavedScoreCurve(
      {
        start_s: 0,
        window_s: 10,
        stride_s: 10,
        scores: [0.1, 2.5, 3.0, 0.2, 0.1, 3.0, 0.1],
        smoothed: [1.3, 1.8667, 1.9, 1.1, 1.1, 1.0667, 1.55],
        smooth_windows: 3,
        min_gap_s: 60,
        rules_applied: true,
        peak_indices: [2, 5],
        kept_peak_indices: [2],
        candidate_peaks: [{ candidate_id: "c001", window_index: 2 }],
      },
      70,
    )!;

    render(
      <ScoreCurveChart
        curve={curve}
        span={{ startS: 0, endS: 70 }}
        rangeWindow={null}
        focusCandidate={null}
      />,
    );

    const image = screen.getByTestId("score-curve-image");
    expect(image.getAttribute("role")).toBe("img");
    expect(within(image).queryAllByRole("button")).toHaveLength(0);

    const hitArea = screen.getByTestId("score-plot-hit-area");
    vi.spyOn(hitArea, "getBoundingClientRect").mockReturnValue({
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

    // Tap the exact displayed center of the suppressed equal-scoring peak dot.
    const suppressedDot = screen.getByTestId("suppressed-peak");
    fireEvent.click(hitArea, {
      clientX: (parseFloat(suppressedDot.style.left) / 100) * 311,
      clientY: (parseFloat(suppressedDot.style.top) / 100) * 160,
    });
    const readout = screen.getByTestId("score-peak-readout");
    expect(readout.textContent).toContain("earlier start wins ties");
    expect(readout.textContent).toContain("snapped from smoothed max");
  });

  it("taps a distinct suppressed dot near a kept peak at 375 px without a kept overlay hijacking it, and falls back to the selector for overlapping dots", () => {
    // 800-window (8000 s) dense VOD with 200 peaks: suppressed dot at 10:10 (window 61, lower score)
    // sits near kept peak at 13:30 (window 81, higher score), plus two overlapping dots at windows 400 & 402.
    const n = 800;
    const scores = Array.from({ length: n }, () => 0.0);
    const peakIndices: number[] = [];
    const keptIndices: number[] = [];
    for (let k = 0; k < 200; k += 1) {
      const idx = k * 4 + 1;
      peakIndices.push(idx);
      const isKept = (k + 1) % 5 === 0;
      scores[idx] = isKept ? 4.5 : 1.5 + (k % 3) * 0.2;
      if (isKept) keptIndices.push(idx);
    }
    // Window 61 = 10:10–10:20 (suppressed, low score, distinct vertically from neighbors);
    // window 77/81 = ~13:00–13:30 (kept, high score).
    scores[61] = 0.5;
    if (!keptIndices.includes(81)) keptIndices.push(81);
    scores[81] = 4.8;
    // Windows 401 and 405 have the same score and sit < 3 px apart at 375 px -> truly overlapping.
    scores[401] = 2.0;
    scores[405] = 2.0;
    const smoothed = scores.map((_, i) => {
      const lo = Math.max(0, i - 1);
      const hi = Math.min(n - 1, i + 1);
      let s = 0;
      for (let k = lo; k <= hi; k += 1) s += scores[k];
      return s / (hi - lo + 1);
    });
    const curve = buildSavedScoreCurve(
      {
        start_s: 0,
        window_s: 10,
        stride_s: 10,
        scores,
        smoothed,
        smooth_windows: 3,
        min_gap_s: 60,
        rules_applied: false,
        peak_indices: peakIndices,
        kept_peak_indices: keptIndices,
        candidate_peaks: [],
      },
      n * 10,
    )!;

    const { container } = render(
      <ScoreCurveChart
        curve={curve}
        span={{ startS: 0, endS: n * 10 }}
        rangeWindow={null}
        focusCandidate={null}
      />,
    );

    const hitArea = screen.getByTestId("score-plot-hit-area");
    vi.spyOn(hitArea, "getBoundingClientRect").mockReturnValue({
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

    // Only 3 tabbable controls (Prev, Next, Select) — NOT 200 tab stops, and zero overlapping buttons.
    const tabbable = Array.from(
      container.querySelectorAll<HTMLElement>("button, select, a, input"),
    ).filter((el) => el.tabIndex >= 0);
    expect(tabbable).toHaveLength(3);
    expect(within(hitArea).queryAllByRole("button")).toHaveLength(0);

    // Tapping the exact displayed center of the suppressed dot at window 61 (10:10) selects 10:10,
    // NOT the nearby kept peak at window 81 (13:30)!
    const dot61 = container.querySelector<HTMLElement>(
      '[data-window-index="61"]',
    )!;
    fireEvent.click(hitArea, {
      clientX: (parseFloat(dot61.style.left) / 100) * 311,
      clientY: (parseFloat(dot61.style.top) / 100) * 160,
    });
    const readout = screen.getByTestId("score-peak-readout");
    expect(readout.textContent).toContain("Suppressed snapped peak");
    expect(readout.textContent).toContain("10:10–10:20");

    // Tapping an overlapping cluster (< 6 px apart) prompts the user to use the selector instead of guessing.
    const dot401 = container.querySelector<HTMLElement>(
      '[data-window-index="401"]',
    )!;
    fireEvent.click(hitArea, {
      clientX: (parseFloat(dot401.style.left) / 100) * 311,
      clientY: (parseFloat(dot401.style.top) / 100) * 160,
    });
    expect(readout.textContent).toContain(
      "Multiple snapped peaks overlap here",
    );

    // Every one of the 200 peaks remains selectable via the compact selector.
    const select = screen.getByTestId("score-peak-select") as HTMLSelectElement;
    expect(select.options.length).toBe(201);
    fireEvent.change(select, { target: { value: "405" } });
    expect(readout.textContent).toContain("1:07:30–1:07:40");
  });
});
