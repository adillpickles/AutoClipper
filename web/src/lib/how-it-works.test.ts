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
  findSmoothedLocalMaxima,
  formatRankScore,
  hitTestDisplayedDots,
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

  it("preserves explicit ranges covering >= 98% of the VOD, ignores requested range on mock fixtures, and falls back only for legacy non-mock results", () => {
    const nearlyWhole: AnalysisResult = {
      ...EXAMPLE,
      vod: { ...EXAMPLE.vod, duration_s: 360 },
      analysis_range: { start_s: 0, end_s: 355 },
    };
    expect(resolveRankedRange(nearlyWhole)).toEqual({ startS: 0, endS: 355 });

    // Mock jobs ignore requested ranges per api-contract.md § 11: must NOT claim the fixture is ranged.
    expect(
      resolveRankedRange(EXAMPLE, { range_start_s: 60, range_end_s: 240 }),
    ).toBeNull();
    expect(
      walkthroughSpan(EXAMPLE, "range", { range_start_s: 60, range_end_s: 240 })
        .span,
    ).toEqual({ startS: 0, endS: 360 });

    // Real result with window_scores and no analysis_range also ranked the whole VOD.
    expect(
      resolveRankedRange(BACKEND_SYNTHETIC, {
        range_start_s: 60,
        range_end_s: 180,
      }),
    ).toBeNull();

    // Pre-#265 legacy non-mock result (no analysis_range, no window_scores) still falls back to jobOptions.
    const legacy: AnalysisResult = {
      ...BACKEND_SYNTHETIC,
      vod: { ...BACKEND_SYNTHETIC.vod, duration_s: 360 },
      analysis_range: null,
      window_scores: null,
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
    expect(stats.hasSourceViewerMoments).toBe(true);
    expect(stats.viewerMoments).toHaveLength(1);
    expect(stats.viewerMoments[0].startS).toBe(124);
    expect(stats.viewerMoments[0].endS).toBe(146);
    expect(stats.viewerMoments[0].overlappingCandidates[0].candidateId).toBe(
      "c001",
    );
    expect(stats.clipBackedCandidates.map((m) => m.candidateId)).toEqual([
      "c001",
    ]);
    expect(stats.spanSummary).toContain("1:40–3:20");
    expect(stats.spanSummary).toContain("1 merged viewer-clip moment");
  });

  it("includes source viewer moments that overlap no returned candidate, and falls back on legacy results", () => {
    const withUnmerged: AnalysisResult = {
      ...EXAMPLE,
      viewer_moments: [
        { start_s: 44, end_s: 60, n_clips: 1 },
        { start_s: 200, end_s: 215, n_clips: 2 }, // no candidate overlaps [200, 215)
      ],
    };
    const stats = summarizeSignals(withUnmerged, { startS: 0, endS: 360 });
    expect(stats.hasSourceViewerMoments).toBe(true);
    expect(stats.viewerMoments).toHaveLength(2);
    expect(stats.viewerMoments[1].overlappingCandidates).toEqual([]);

    const legacy: AnalysisResult = { ...EXAMPLE, viewer_moments: undefined };
    const legacyStats = summarizeSignals(legacy, { startS: 100, endS: 200 });
    expect(legacyStats.hasSourceViewerMoments).toBe(false);
    expect(legacyStats.viewerMoments).toEqual([]);
    expect(legacyStats.spanSummary).toContain("1 clip-backed candidate");
  });
});

describe("buildSavedScoreCurve & windowedActivityPaths", () => {
  it("reads full-precision saved window scores, smoothed local maxima and snapped/kept peaks", () => {
    const mockCurve = buildSavedScoreCurve(
      EXAMPLE.window_scores,
      EXAMPLE.vod.duration_s,
    );
    expect(mockCurve).not.toBeNull();
    expect(mockCurve!.points).toHaveLength(36);
    expect(mockCurve!.smoothedPeakCount).toBe(4);
    expect(mockCurve!.snappedPeakCount).toBe(4);
    expect(mockCurve!.keptPeakCount).toBe(3);
    expect(mockCurve!.suppressedPeakCount).toBe(1);
    const suppressed17 = mockCurve!.peaks.find((p) => p.windowIndex === 17);
    expect(suppressed17?.kept).toBe(false);
    expect(suppressed17?.suppressedByWindowIndex).toBe(13);
    expect(suppressed17?.suppressedByTie).toBe(false);

    const backendCurve = buildSavedScoreCurve(
      BACKEND_SYNTHETIC.window_scores,
      BACKEND_SYNTHETIC.vod.duration_s,
    );
    expect(backendCurve).not.toBeNull();
    expect(backendCurve!.points).toHaveLength(26);
    expect(backendCurve!.rulesApplied).toBe(true);
    expect(backendCurve!.keptPeakCount).toBe(4);
    // Window 6 was the original smoothed local maximum and snapped to raw peak window 7!
    const peak7 = backendCurve!.peaks.find((p) => p.windowIndex === 7);
    expect(peak7?.snappedFromSmoothedIndices).toContain(6);
    // Every candidate peak matches its full-precision saved candidate score exactly.
    for (const cand of BACKEND_SYNTHETIC.candidates) {
      const point = backendCurve!.points.find((p) =>
        p.candidateIds.includes(cand.candidate_id),
      );
      expect(point).toBeDefined();
      expect(point!.score).toBe(cand.score);
    }
  });

  it("handles near-tie full-precision scores and equal-score earlier-start suppression ties", () => {
    const nearTie = buildSavedScoreCurve(
      {
        start_s: 0,
        window_s: 10,
        stride_s: 10,
        scores: [0, 0.00001, 0.00004, 0.00001, 0],
        smoothed: [0.000005, 0.0000166667, 0.00002, 0.0000166667, 0.000005],
        smooth_windows: 3,
        min_gap_s: 60,
        rules_applied: false,
        peak_indices: [2],
        kept_peak_indices: [2],
        candidate_peaks: [{ candidate_id: "c001", window_index: 2 }],
      },
      50,
    );
    expect(nearTie!.points[2].score).toBe(0.00004);
    expect(formatRankScore(0.00004)).toBe("0.00004");
    expect(
      findSmoothedLocalMaxima(nearTie!.points.map((p) => p.smoothed)),
    ).toEqual([2]);

    // Equal-scoring peaks 30 s apart: earlier start wins the tie and suppresses the later one.
    const tie = buildSavedScoreCurve(
      {
        start_s: 0,
        window_s: 10,
        stride_s: 10,
        scores: [0, 3.0, 0, 0, 3.0, 0],
        smoothed: [1.5, 1.0, 1.0, 1.0, 1.0, 1.5],
        smooth_windows: 3,
        min_gap_s: 60,
        rules_applied: false,
        peak_indices: [1, 4],
        kept_peak_indices: [1],
        candidate_peaks: [],
      },
      60,
    );
    const suppressed = tie!.peaks.find((p) => p.windowIndex === 4);
    expect(suppressed?.kept).toBe(false);
    expect(suppressed?.suppressedByWindowIndex).toBe(1);
    expect(suppressed?.suppressedByTie).toBe(true);
  });

  it("returns null for legacy results without window_scores", () => {
    expect(buildSavedScoreCurve(null, 360)).toBeNull();
    expect(buildSavedScoreCurve(undefined, 360)).toBeNull();
  });

  it("handles projected window_scores missing candidate_peaks without throwing", () => {
    const partial = {
      ...EXAMPLE.window_scores!,
      candidate_peaks: undefined as unknown as [],
    };
    const curve = buildSavedScoreCurve(partial, EXAMPLE.vod.duration_s);
    expect(curve).not.toBeNull();
    expect(curve!.snappedPeakCount).toBe(4);
  });

  it("hitTestDisplayedDots selects the nearest distinct dot, flags overlapping dots as ambiguous, and ignores distant taps", () => {
    // Distinct suppressed dot at (24, 92) and nearby kept dot at (32, 62): tapping suppressed hits suppressed.
    const dots = [
      { id: "suppressed_61", x: 24, y: 92 },
      { id: "kept_81", x: 32, y: 62 },
    ];
    expect(hitTestDisplayedDots(dots, 24, 92)).toEqual({
      kind: "hit",
      id: "suppressed_61",
    });
    expect(hitTestDisplayedDots(dots, 32, 62)).toEqual({
      kind: "hit",
      id: "kept_81",
    });
    // Blank space beyond 20 px radius misses cleanly.
    expect(hitTestDisplayedDots(dots, 120, 40)).toEqual({ kind: "miss" });

    // Visually overlapping dots (< 6 px apart) report ambiguous so the UI directs users to the selector.
    const overlapping = [
      { id: "a", x: 50, y: 50 },
      { id: "b", x: 53, y: 51 },
    ];
    expect(hitTestDisplayedDots(overlapping, 50, 50).kind).toBe("ambiguous");
  });

  it("clips activity paths cleanly to non-grid ranges without leaking out-of-viewport bin values, and preserves gaps", () => {
    // 10 s bins over 60 s: bin 0 = 100 (outside [15, 45]), bin 1 = 20, bin 2 = 40, bin 3 = 60, bin 4 = 80, bin 5 = 100 (outside [15, 45]).
    const act = {
      step_s: 10,
      chat: [100, 20, 40, 60, 80, 100],
      loudness: null,
    };
    const paths = windowedActivityPaths(act, 60, { startS: 15, endS: 45 });
    expect(paths).not.toBeNull();
    expect(paths!.chat).toHaveLength(1);
    // Parse vertices of the top polyline (before closing to VIEW_H).
    const coords = Array.from(
      paths!.chat[0].matchAll(/[ML]([\d.]+)\s+([\d.]+)/g),
    ).map((m) => [Number(m[1]), Number(m[2])]);
    // Start point at x=0 corresponds to t=15 (center of bin 1 = 20, NOT bin 0 = 100!)
    // End point at x=1000 corresponds to t=45 (center of bin 4 = 80, NOT bin 5 = 100!)
    const startY = coords[0][1];
    const endY = coords[coords.length - 3][1]; // last curve vertex before closing L1000 100 L0 100 Z
    // Lower value = larger y in SVG coordinates (y=0 is top), so startY (val 20) MUST be > endY (val 80) and NOT equal to top (val 100).
    expect(startY).toBeGreaterThan(endY);
    expect(startY).toBeGreaterThan(70); // val 20 is near bottom (~81), whereas val 100 would be top (18)
    expect(endY).toBeGreaterThan(25); // val 80 is strictly below val 100 (18)

    // Non-grid range with a gap: bin 0 outside, bin 2 null (gap [20, 30)), bins 1 & 3..4 measured.
    const gappy = {
      step_s: 10,
      chat: [100, 20, null, 60, 80, 100],
      loudness: null,
    };
    const gappyPaths = windowedActivityPaths(gappy, 60, {
      startS: 15,
      endS: 45,
    });
    expect(gappyPaths!.chat).toHaveLength(2);
    expect(gappyPaths!.chatGaps).toHaveLength(1);
    expect(gappyPaths!.chatGaps[0].startS).toBe(20);
    expect(gappyPaths!.chatGaps[0].endS).toBe(30);

    // Non-center boundary [12, 48] interpolates cleanly between neighboring bin centers (5→15 and 45→55).
    const interp = windowedActivityPaths(act, 60, { startS: 12, endS: 48 });
    const interpCoords = Array.from(
      interp!.chat[0].matchAll(/[ML]([\d.]+)\s+([\d.]+)/g),
    ).map((m) => [Number(m[1]), Number(m[2])]);
    // At t=12 (70% from bin 0 [100] to bin 1 [20] -> value 44), y must lie strictly between bin 0's y (18) and bin 1's y (~81).
    expect(interpCoords[0][0]).toBe(0);
    expect(interpCoords[0][1]).toBeGreaterThan(18);
    expect(interpCoords[0][1]).toBeLessThan(startY);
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

  it("identifies mock, single-family, no_signals, composite and trained scorers with three-state rule provenance", () => {
    const mockInfo = scorerDisplayInfo(
      { kind: "mock", name: "mock", run_id: null },
      false,
    );
    expect(mockInfo.isMock).toBe(true);
    expect(mockInfo.rulesState).toBe("off");
    expect(mockInfo.rulesBadgeText).toBe("#192 rules: off");

    const noSig = scorerDisplayInfo({
      kind: "heuristic",
      name: "no_signals",
      run_id: null,
    });
    expect(noSig.isNoSignals).toBe(true);
    expect(noSig.rulesState).toBe("off");

    // Single-family scorers cover applied (degraded default), off (explicit), and unknown (legacy).
    const chatSpikeApplied = scorerDisplayInfo(
      { kind: "heuristic", name: "chat_spike", run_id: null },
      true,
    );
    expect(chatSpikeApplied.badgeText).toBe("Single-family scorer");
    expect(chatSpikeApplied.rulesState).toBe("applied");
    expect(chatSpikeApplied.detail).toContain("degraded from the default");
    expect(chatSpikeApplied.detail).toContain("#192 ranking rules applied");

    const chatSpikeOff = scorerDisplayInfo(
      { kind: "heuristic", name: "chat_spike", run_id: null },
      false,
    );
    expect(chatSpikeOff.rulesState).toBe("off");

    const loudnessUnknown = scorerDisplayInfo(
      { kind: "heuristic", name: "loudness", run_id: null },
      undefined,
    );
    expect(loudnessUnknown.badgeText).toBe("Single-family scorer");
    expect(loudnessUnknown.rulesState).toBe("unknown");
    expect(loudnessUnknown.rulesBadgeText).toBe("#192 rules: unknown");

    // Composite scorer MUST report unknown on legacy results instead of assuming rules ran.
    const legacyComposite = scorerDisplayInfo(
      { kind: "heuristic", name: "chat_loudness", run_id: null },
      undefined,
    );
    expect(legacyComposite.isDefaultComposite).toBe(true);
    expect(legacyComposite.rulesState).toBe("unknown");
    expect(legacyComposite.detail).toContain(
      "not recorded on this older result",
    );

    const appliedComposite = scorerDisplayInfo(
      { kind: "heuristic", name: "chat_loudness", run_id: null },
      true,
    );
    expect(appliedComposite.rulesState).toBe("applied");

    const offComposite = scorerDisplayInfo(
      { kind: "heuristic", name: "chat_loudness", run_id: null },
      false,
    );
    expect(offComposite.rulesState).toBe("off");

    const trained = scorerDisplayInfo(
      { kind: "trained_model", name: "logreg", run_id: "exp-005-seed0" },
      false,
    );
    expect(trained.label).toContain("exp-005-seed0");
    expect(trained.rulesState).toBe("off");

    expect(clipLengthLabel("short").label).toBe("Short (15–30 s)");
    expect(clipLengthLabel(undefined).label).toBe("Auto default (20–45 s)");
    expect(clipLengthLabel("short", { isMock: true }).label).toContain(
      "mock ignores clip length",
    );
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
