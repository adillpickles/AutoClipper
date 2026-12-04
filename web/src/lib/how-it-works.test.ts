import { describe, expect, it } from "vitest";

import exampleResult from "@/lib/api/fixtures/result-example.json";
import type { AnalysisResult, Candidate } from "@/lib/api/types";
import {
  buildTopTenWalkthrough,
  buildWindowStrip,
  candidateResultsHref,
  computeActivityScores,
  detectScorePeaks,
  expectedWindowCount,
  rollingMean,
  scorerDisplayInfo,
  summarizeSignals,
  walkthroughSpan,
  windowedActivityPaths,
  type ScorePoint,
} from "@/lib/how-it-works";
import {
  EXPERIMENT_RESULTS,
  LOGREG_COLLINEAR_PAIR,
  LOGREG_TOP_FEATURES,
} from "@/lib/how-it-works-data";

const EXAMPLE = exampleResult as unknown as AnalysisResult;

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

describe("walkthroughSpan and expectedWindowCount", () => {
  it("defaults to analysis_range when present and switches to whole VOD", () => {
    const ranged: AnalysisResult = {
      ...EXAMPLE,
      vod: { ...EXAMPLE.vod, duration_s: 7873 },
      analysis_range: { start_s: 1702, end_s: 2590 },
    };
    expect(walkthroughSpan(ranged, "range").span).toEqual({
      startS: 1702,
      endS: 2590,
    });
    expect(walkthroughSpan(ranged, "whole").span).toEqual({
      startS: 0,
      endS: 7873,
    });
  });

  it("drops a final partial window shorter than 5 s when n_windows is omitted", () => {
    expect(
      expectedWindowCount({
        vod: { duration_s: 104 },
        n_windows: null,
        analysis_range: null,
      }),
    ).toBe(10);
    expect(
      expectedWindowCount({
        vod: { duration_s: 105 },
        n_windows: null,
        analysis_range: null,
      }),
    ).toBe(11);
    expect(
      expectedWindowCount({
        vod: { duration_s: 7873 },
        n_windows: 88,
        analysis_range: { start_s: 1702, end_s: 2590 },
      }),
    ).toBe(88);
  });
});

describe("buildWindowStrip (Step 1)", () => {
  it("builds 12 ten-second windows centered around the #1 candidate and flags overlap & clips", () => {
    const strip = buildWindowStrip(EXAMPLE);
    expect(strip.windows).toHaveLength(12);
    expect(strip.totalWindows).toBe(36);
    expect(strip.activityStepS).toBe(10);
    expect(strip.windowsPerActivityBin).toBe(1);

    // c001 is [118, 148): windows overlapping it should be marked inFocusCandidate and topRank = 1.
    const focused = strip.windows.filter((w) => w.inFocusCandidate);
    expect(focused.length).toBeGreaterThanOrEqual(3);
    expect(focused.every((w) => w.topRank === 1)).toBe(true);
    expect(focused.every((w) => w.hasViewerClips)).toBe(true);
    // Consecutive 10 s windows.
    for (let i = 1; i < strip.windows.length; i += 1) {
      expect(strip.windows[i].startS).toBe(strip.windows[i - 1].startS + 10);
    }
  });

  it("reports windowsPerActivityBin for coarser downsampled activity and marks chat gaps", () => {
    const gappy: AnalysisResult = {
      ...EXAMPLE,
      vod: { ...EXAMPLE.vod, duration_s: 600 },
      n_windows: 60,
      activity: {
        step_s: 30,
        chat: [1.0, 2.0, null, null, 8.0, 4.0, 2.0, 1.0, 1.5, 1.2],
        loudness: [-30, -28, -26, -24, -14, -20, -28, -30, -29, -31],
      },
    };
    const strip = buildWindowStrip(gappy, EXAMPLE.candidates[0]);
    expect(strip.activityStepS).toBe(30);
    expect(strip.windowsPerActivityBin).toBe(3);
    // Bins 2 and 3 cover 60..120 s and have null chat.
    const gapWindows = strip.windows.filter(
      (w) => w.startS >= 60 && w.startS < 120,
    );
    expect(gapWindows.length).toBeGreaterThan(0);
    expect(gapWindows.every((w) => w.chatMissing)).toBe(true);
  });
});

describe("summarizeSignals (Step 2)", () => {
  it("finds chat peak, loudness peak and viewer-clipped moments on the example stream", () => {
    const span = { startS: 0, endS: EXAMPLE.vod.duration_s };
    const stats = summarizeSignals(EXAMPLE, span);
    expect(stats.hasChat).toBe(true);
    expect(stats.hasLoudness).toBe(true);
    expect(stats.chatPeak?.value).toBeCloseTo(8.058, 3);
    expect(stats.chatPeak?.timeS).toBe(125);
    expect(stats.loudnessPeak?.value).toBeCloseTo(-14.1, 1);
    expect(stats.loudnessPeak?.timeS).toBe(255);
    expect(stats.nViewerClipsTotal).toBe(4);
    // c001 (both, 3 clips) and c003 (viewer_clips, 1 clip); c002 is discovered with 0 clips.
    expect(stats.viewerClipMarkers.map((m) => m.candidateId)).toEqual([
      "c003",
      "c001",
    ]);
  });
});

describe("computeActivityScores and detectScorePeaks (Step 3)", () => {
  it("computes centred 3-window rolling mean ignoring nulls", () => {
    expect(rollingMean([1, 4, 7, null, 10], 3)).toEqual([
      2.5,
      4,
      5.5,
      null,
      10,
    ]);
  });

  it("suppresses lower peaks within 60 s of a taller peak and handles plateaus", () => {
    const points: ScorePoint[] = [
      {
        index: 0,
        startS: 0,
        endS: 10,
        midS: 5,
        chatZ: 0,
        loudnessZ: 0,
        rawScore: 0,
        smoothedScore: 0,
      },
      {
        index: 1,
        startS: 10,
        endS: 20,
        midS: 15,
        chatZ: 1,
        loudnessZ: 1,
        rawScore: 2.0,
        smoothedScore: 1.5,
      },
      {
        index: 2,
        startS: 20,
        endS: 30,
        midS: 25,
        chatZ: 0,
        loudnessZ: 0,
        rawScore: 0.5,
        smoothedScore: 0.8,
      },
      // Taller peak 30 s away (45 - 15 = 30 < 60): should keep this one and suppress index 1.
      {
        index: 3,
        startS: 40,
        endS: 50,
        midS: 45,
        chatZ: 3,
        loudnessZ: 2,
        rawScore: 5.0,
        smoothedScore: 3.5,
      },
      {
        index: 4,
        startS: 50,
        endS: 60,
        midS: 55,
        chatZ: 0,
        loudnessZ: 0,
        rawScore: 0.1,
        smoothedScore: 0.2,
      },
      // Far plateau peak 100 s away (145 - 45 = 100 >= 60): should be kept, snapping to higher raw score.
      {
        index: 5,
        startS: 130,
        endS: 140,
        midS: 135,
        chatZ: 2,
        loudnessZ: 1,
        rawScore: 2.5,
        smoothedScore: 2.2,
      },
      {
        index: 6,
        startS: 140,
        endS: 150,
        midS: 145,
        chatZ: 2,
        loudnessZ: 1,
        rawScore: 3.2,
        smoothedScore: 2.2,
      },
      {
        index: 7,
        startS: 150,
        endS: 160,
        midS: 155,
        chatZ: 0,
        loudnessZ: 0,
        rawScore: 0,
        smoothedScore: 0.1,
      },
    ];
    const peaks = detectScorePeaks(points, 60);
    expect(peaks).toHaveLength(3);
    expect(peaks.find((p) => p.index === 3)?.kept).toBe(true);
    expect(peaks.find((p) => p.index === 1)?.kept).toBe(false);
    expect(peaks.find((p) => p.index === 6)?.kept).toBe(true);
  });

  it("produces z-scored combined series and peaks for the example analysis", () => {
    const curve = computeActivityScores(
      EXAMPLE.activity,
      EXAMPLE.vod.duration_s,
      { startS: 0, endS: EXAMPLE.vod.duration_s },
    );
    expect(curve).not.toBeNull();
    expect(curve!.points).toHaveLength(36);
    expect(curve!.keptPeakCount).toBeGreaterThanOrEqual(2);
    // Top kept peak should sit near c001 (around 120–140 s) where both chat and loudness spike.
    const best = [...curve!.peaks].sort((a, b) => b.rawScore - a.rawScore)[0];
    expect(best.kept).toBe(true);
    expect(best.timeS).toBeGreaterThanOrEqual(115);
    expect(best.timeS).toBeLessThanOrEqual(155);
  });

  it("degrades cleanly when only one signal family arrived", () => {
    const chatOnly = computeActivityScores(
      { step_s: 10, chat: [1, 2, 10, 2, 1], loudness: null },
      50,
      { startS: 0, endS: 50 },
    );
    expect(chatOnly).not.toBeNull();
    expect(chatOnly!.hasChat).toBe(true);
    expect(chatOnly!.hasLoudness).toBe(false);
    expect(chatOnly!.points[2].rawScore).toBeGreaterThan(1.5);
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

describe("buildTopTenWalkthrough (Step 4)", () => {
  it("separates Top 10 from extra candidates and computes length and spacing stats", () => {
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
    expect(walkthrough.minStartGapS).toBe(75);
    expect(walkthrough.sourceCounts).toEqual({
      both: 6,
      discovered: 3,
      viewer_clips: 1,
    });
  });

  it("formats results clip deep links and scorer display labels", () => {
    expect(candidateResultsHref("job_abc", "c001")).toBe(
      "/jobs/job_abc/results?clip=c001",
    );
    expect(
      scorerDisplayInfo({
        kind: "heuristic",
        name: "chat_loudness",
        run_id: null,
      }).label,
    ).toBe("Chat + loudness");
    expect(
      scorerDisplayInfo({ kind: "mock", name: "mock", run_id: null }).label,
    ).toBe("Mock scorer");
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
    expect(lgbm?.hitRateAt10).toBeNull();
    expect(lgbm?.topClipRecallAt10).toBeNull();

    // Check top exp-005 laugh coefficient and collinear pair documentation.
    expect(LOGREG_TOP_FEATURES[0].feature).toBe("chat_laugh_rate");
    expect(LOGREG_TOP_FEATURES[0].coefficient).toBe(1.437);
    expect(LOGREG_COLLINEAR_PAIR.pearsonR).toBe(0.99);
  });
});
