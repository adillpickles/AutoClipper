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

    // Simulate Chromium focus-before-click on the first tap: readout MUST stay selected!
    const markers = screen.getAllByTestId("viewer-moment-marker");
    expect(markers.length).toBeGreaterThan(0);
    expect(markers.every((btn) => btn.tabIndex === -1)).toBe(true);
    fireEvent.focus(markers[0]);
    fireEvent.click(markers[0]);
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

describe("ScoreCurveChart (first tap, role=img separation, crowded peaks, snapped vs smoothed maxima)", () => {
  it("selects on first focus+click, distinguishes smoothed maxima from snapped peaks, and explains tie suppression", () => {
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

    // First focus+click on the suppressed equal-scoring peak selects and keeps readout visible.
    const suppressedBtn = screen.getByTestId("suppressed-peak");
    expect(suppressedBtn.tabIndex).toBe(-1);
    fireEvent.focus(suppressedBtn);
    fireEvent.click(suppressedBtn);
    const readout = screen.getByTestId("score-peak-readout");
    expect(readout.textContent).toContain("earlier start wins ties");
    expect(readout.textContent).toContain("snapped from smoothed max");
  });

  it("uses compact Prev/Select/Next tab stops instead of hundreds of 20 px tab stops on crowded VODs", () => {
    const n = 240; // 40-minute VOD with 120 alternating peaks!
    const scores = Array.from({ length: n }, (_, i) =>
      i % 2 === 1 ? 2.0 + (i % 7) * 0.1 : 0.0,
    );
    const smoothed = scores.map((_, i) => {
      const lo = Math.max(0, i - 1);
      const hi = Math.min(n - 1, i + 1);
      let s = 0;
      for (let k = lo; k <= hi; k += 1) s += scores[k];
      return s / (hi - lo + 1);
    });
    const peakIndices = Array.from({ length: 120 }, (_, k) => k * 2 + 1);
    const keptIndices = peakIndices.filter((_, k) => k % 3 === 0);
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

    // Every single one of the 120 peaks is reachable via the compact selector.
    const select = screen.getByTestId("score-peak-select") as HTMLSelectElement;
    expect(select.options.length).toBe(121); // placeholder + 120 peaks

    // Tab stops inside the entire chart figure: only Prev, Select, Next (3 total, NOT 120!).
    const tabbable = Array.from(
      container.querySelectorAll<HTMLElement>("button, select, a, input"),
    ).filter((el) => el.tabIndex >= 0);
    expect(tabbable).toHaveLength(3);

    // Direct-tap buttons on the plot are de-crowded (far fewer than 120 overlapping buttons).
    const plotButtons = [
      ...screen.queryAllByTestId("kept-peak"),
      ...screen.queryAllByTestId("suppressed-peak"),
    ];
    expect(plotButtons.length).toBeLessThan(30);
    expect(plotButtons.every((b) => b.tabIndex === -1)).toBe(true);

    // Selecting any crowded peak via the selector updates the readout cleanly.
    fireEvent.change(select, { target: { value: String(peakIndices[75]) } });
    expect(screen.getByTestId("score-peak-readout").textContent).toContain(
      "window",
    );
  });
});
