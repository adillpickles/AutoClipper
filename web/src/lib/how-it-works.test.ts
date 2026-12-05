import { describe, expect, it } from "vitest";

import exampleResult from "@/lib/api/fixtures/result-example.json";
import type { AnalysisResult, Candidate } from "@/lib/api/types";
import {
  buildSavedScoreCurve,
  buildTopTenWalkthrough,
  buildWindowStrip,
  candidateResultsHref,
  clipLengthLabel,
  expectedWindowCount,
  resolveRankedRange,
  scorerDisplayInfo,
  summarizeSignals,
  vodAlignedRankedWindows,
  walkthroughSpan,
  windowedActivityPaths,
} from "@/lib/how-it-works";
import {
  EXPERIMENT_RESULTS,
  LOGREG_COLLINEAR_PAIR,
  LOGREG_TOP_FEATURES,
} from "@/lib/how-it-works-data";
import backendSyntheticResult from "@/test/how-it-works-synthetic-result.json";

const EXAMPLE = exampleResult as unknown as AnalysisResult;
const BACKEND_SYNTHETIC = backendSyntheticResult as unknown as AnalysisResult;

function makeCandidate(
  overrides: Partial<Candidate> & { candidate_id: string; rank: number },
): Candidate {
  return {
    score: 3.0 - overrides.rank * 0.1,
    start_s: overrides.rank * 100,
    end_s: overrides.rank * 100 + 30,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: ["chat_msg_rate_z"],
    ...overrides,
  };
}

describe("resolveRankedRange and VOD-aligned windows (Medium 1)", () => {
  it("counts exact wholly contained VOD-aligned windows for non-grid range [13, 78)", () => {
    const windows = vodAlignedRankedWindows(120, { startS: 13, endS: 78 });
    expect(windows.map((w) => [w.startS, w.endS])).toEqual([
      [20, 30],
      [30, 40],
      [40, 50],
      [50, 60],
      [60, 70],
    ]);
    expect(
      expectedWindowCount({
        vod: { duration_s: 120 },
        n_windows: null,
        analysis_range: { start_s: 13, end_s: 78 },
        window_scores: null,
        scorer: { kind: "heuristic", name: "chat_loudness", run_id: null },
      }),
    ).toBe(5);
  });

  it("applies the final < 5 s VOD tail rule before range filtering", () => {
    expect(vodAlignedRankedWindows(104, null)).toHaveLength(10);
    expect(vodAlignedRankedWindows(105, null)).toHaveLength(11);
    expect(
      vodAlignedRankedWindows(104, { startS: 80, endS: 104 }),
    ).toHaveLength(2);
  });

  it("preserves explicit ranges covering >= 98% of the VOD and falls back to legacy job options", () => {
    const nearlyWhole: AnalysisResult = {
      ...EXAMPLE,
      vod: { ...EXAMPLE.vod, duration_s: 360 },
      analysis_range: { start_s: 0, end_s: 355 },
    };
    expect(resolveRankedRange(nearlyWhole)).toEqual({ startS: 0, endS: 355 });

    const legacy: AnalysisResult = {
      ...EXAMPLE,
      analysis_range: null,
    };
    expect(
      resolveRankedRange(legacy, { range_start_s: 60, range_end_s: 240 }),
    ).toEqual({ startS: 60, endS: 240 });
    expect(
      walkthroughSpan(legacy, "range", { range_start_s: 60, range_end_s: 240 })
        .span,
    ).toEqual({ startS: 60, endS: 240 });
    expect(
      walkthroughSpan(legacy, "whole", { range_start_s: 60, range_end_s: 240 })
        .span,
    ).toEqual({ startS: 0, endS: 360 });
  });

  it("returns null window count for no_signals runs when n_windows is absent", () => {
    expect(
      expectedWindowCount({
        vod: { duration_s: 360 },
        n_windows: null,
        analysis_range: null,
        window_scores: null,
        scorer: { kind: "heuristic", name: "no_signals", run_id: null },
      }),
    ).toBeNull();
  });
});

describe("buildWindowStrip with true-resolution saved activity bins (High 2)", () => {
  it("exposes exact per-window rank scores from a backend-produced result", () => {
    const strip = buildWindowStrip(BACKEND_SYNTHETIC);
    expect(strip.hasWindowScores).toBe(true);
    expect(strip.totalWindows).toBe(26);
    expect(strip.windows).toHaveLength(12);
    expect(strip.windows.every((w) => w.rankScore !== null)).toBe(true);
    // Activity on a 256 s stream uses 10 s bins (1 bin per window).
    expect(strip.activityStepS).toBe(10);
    expect(strip.activityBins).toHaveLength(12);
  });

  it("never repeats coarse 30 s activity bins across three 10 s cells and flags null gaps", () => {
    const coarse: AnalysisResult = {
      ...EXAMPLE,
      vod: { ...EXAMPLE.vod, duration_s: 600 },
      n_windows: 60,
      window_scores: null,
      activity: {
        step_s: 30,
        chat: [1.0, 2.0, null, null, 8.0, 4.0, 2.0, 1.0, 1.5, 1.2],
        loudness: [-30, -28, -26, -24, -14, -20, -28, -30, -29, -31],
      },
    };
    const strip = buildWindowStrip(coarse, EXAMPLE.candidates[0]);
    expect(strip.hasWindowScores).toBe(false);
    expect(strip.windows).toHaveLength(12);
    expect(strip.windows.every((w) => w.rankScore === null)).toBe(true);
    // 120 s strip at 30 s per bin = at most 4–5 distinct saved bins (never 12 repeated values).
    expect(strip.activityBins.length).toBeLessThanOrEqual(5);
    const gapBins = strip.activityBins.filter((b) => b.chatMissing);
    expect(gapBins.length).toBeGreaterThan(0);
    expect(gapBins[0].binEndS - gapBins[0].binStartS).toBe(30);
  });
});

describe("summarizeSignals (High 3 & Medium 4)", () => {
  it("scopes bin peaks, missing-chat gaps and clip-backed candidates strictly to the active span", () => {
    const zoomed = { startS: 100, endS: 200 };
    const stats = summarizeSignals(EXAMPLE, zoomed);
    expect(stats.activityStepS).toBe(10);
    expect(stats.chatPeakBin).toEqual({
      value: 8.058,
      binStartS: 120,
      binEndS: 130,
    });
    // Loudness peak inside [100, 200) is -16.2 dBFS at 130–140 (NOT the whole-VOD -14.1 at 250–260!).
    expect(stats.loudnessPeakBin).toEqual({
      value: -16.2,
      binStartS: 130,
      binEndS: 140,
    });
    // Only c001 overlaps [100, 200); c003 is at [40, 62).
    expect(stats.clipBackedCandidates.map((m) => m.candidateId)).toEqual([
      "c001",
    ]);
    expect(stats.spanSummary).toContain("1:40–3:20");
    expect(stats.spanSummary).toContain("1 clip-backed candidate");
  });
});

describe("buildSavedScoreCurve (Blocker 1)", () => {
  it("reads exact saved window scores, smoothed series and kept/suppressed peaks without recomputation", () => {
    const mockCurve = buildSavedScoreCurve(
      EXAMPLE.window_scores,
      EXAMPLE.vod.duration_s,
    );
    expect(mockCurve).not.toBeNull();
    expect(mockCurve!.points).toHaveLength(36);
    expect(mockCurve!.rawPeakCount).toBe(4);
    expect(mockCurve!.keptPeakCount).toBe(3);
    expect(mockCurve!.suppressedPeakCount).toBe(1);
    expect(mockCurve!.peaks.find((p) => p.windowIndex === 17)?.kept).toBe(
      false,
    );

    const backendCurve = buildSavedScoreCurve(
      BACKEND_SYNTHETIC.window_scores,
      BACKEND_SYNTHETIC.vod.duration_s,
    );
    expect(backendCurve).not.toBeNull();
    expect(backendCurve!.points).toHaveLength(26);
    expect(backendCurve!.rulesApplied).toBe(true);
    expect(backendCurve!.keptPeakCount).toBe(4);
    // Every candidate peak aligns with its exact saved candidate score.
    for (const cand of BACKEND_SYNTHETIC.candidates) {
      const point = backendCurve!.points.find((p) =>
        p.candidateIds.includes(cand.candidate_id),
      );
      expect(point).toBeDefined();
      expect(point!.score).toBeCloseTo(cand.score, 3);
    }
  });

  it("returns null for legacy results without window_scores", () => {
    expect(buildSavedScoreCurve(null, 360)).toBeNull();
    expect(buildSavedScoreCurve(undefined, 360)).toBeNull();
  });

  it("builds windowed SVG paths clipped to a zoomed analysis_range", () => {
    const paths = windowedActivityPaths(EXAMPLE.activity, 360, {
      startS: 100,
      endS: 200,
    });
    expect(paths).not.toBeNull();
    expect(paths!.chat.length).toBe(1);
    expect(paths!.loudness.length).toBe(1);
    expect(paths!.chat[0]).toContain("M0 ");
    expect(paths!.chat[0]).toContain("1000 ");
  });
});

describe("buildTopTenWalkthrough, clipLengthLabel & scorerDisplayInfo (High 5 & Medium 2)", () => {
  it("partitions Top 10 from extra candidates and computes length and source counts", () => {
    const candidates: Candidate[] = Array.from({ length: 14 }, (_, idx) =>
      makeCandidate({
        candidate_id: `c${String(idx + 1).padStart(3, "0")}`,
        rank: idx + 1,
        start_s: idx * 75,
        end_s: idx * 75 + (idx === 0 ? 45 : 25),
        source: idx < 6 ? "both" : idx < 9 ? "discovered" : "viewer_clips",
        n_viewer_clips: idx < 6 ? 3 : idx < 9 ? 0 : 1,
      }),
    );
    const walkthrough = buildTopTenWalkthrough({ candidates });
    expect(walkthrough.top10).toHaveLength(10);
    expect(walkthrough.otherCandidates).toHaveLength(4);
    expect(walkthrough.totalCandidates).toBe(14);
    expect(walkthrough.minLenS).toBe(25);
    expect(walkthrough.maxLenS).toBe(45);
    expect(walkthrough.sourceCounts).toEqual({
      both: 6,
      discovered: 3,
      viewer_clips: 1,
    });
  });

  it("identifies mock, single-family, no_signals, composite and trained scorers honestly", () => {
    expect(
      scorerDisplayInfo({ kind: "mock", name: "mock", run_id: null }).isMock,
    ).toBe(true);
    expect(
      scorerDisplayInfo({ kind: "heuristic", name: "no_signals", run_id: null })
        .isNoSignals,
    ).toBe(true);
    expect(
      scorerDisplayInfo({ kind: "heuristic", name: "chat_spike", run_id: null })
        .badgeText,
    ).toBe("Single-family scorer");
    expect(
      scorerDisplayInfo({ kind: "heuristic", name: "loudness", run_id: null })
        .badgeText,
    ).toBe("Single-family scorer");
    expect(
      scorerDisplayInfo(
        { kind: "heuristic", name: "chat_loudness", run_id: null },
        true,
      ).isDefaultComposite,
    ).toBe(true);
    expect(
      scorerDisplayInfo({
        kind: "trained_model",
        name: "logreg",
        run_id: "exp-005-seed0",
      }).label,
    ).toContain("exp-005-seed0");
    expect(clipLengthLabel("short").label).toBe("Short (15–30 s)");
    expect(clipLengthLabel(undefined).label).toBe("Auto default (20–45 s)");
    expect(candidateResultsHref("job_abc", "c001")).toBe(
      "/jobs/job_abc/results?clip=c001",
    );
  });
});

describe("experiment data invariants (exp-004 & exp-005)", () => {
  it("contains only valid CIs for completed runs and explicit pending slots for LightGBM", () => {
    const completed = EXPERIMENT_RESULTS.filter((r) => r.kind !== "pending");
    expect(completed.map((r) => r.id)).toEqual([
      "random",
      "chat_spike",
      "loudness",
      "chat_loudness",
      "logreg",
    ]);
    for (const row of completed) {
      expect(row.hitRateAt10).not.toBeNull();
      expect(row.topClipRecallAt10).not.toBeNull();
      expect(row.hitRateAt10!.ciLowPct).toBeLessThanOrEqual(
        row.hitRateAt10!.meanPct,
      );
      expect(row.hitRateAt10!.meanPct).toBeLessThanOrEqual(
        row.hitRateAt10!.ciHighPct,
      );
      expect(row.topClipRecallAt10!.ciLowPct).toBeLessThanOrEqual(
        row.topClipRecallAt10!.meanPct,
      );
      expect(row.topClipRecallAt10!.meanPct).toBeLessThanOrEqual(
        row.topClipRecallAt10!.ciHighPct,
      );
    }

    const lgbm = EXPERIMENT_RESULTS.find((r) => r.id === "lightgbm");
    expect(lgbm?.kind).toBe("pending");
    expect(lgbm?.pendingIssue).toBe("#43");
    expect(LOGREG_TOP_FEATURES[0].feature).toBe("chat_laugh_rate");
    expect(LOGREG_TOP_FEATURES[0].coefficient).toBe(1.437);
    expect(LOGREG_COLLINEAR_PAIR.pearsonR).toBe(0.99);
  });
});
