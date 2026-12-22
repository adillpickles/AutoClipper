import { describe, expect, it } from "vitest";

import type { AnalysisResult, Candidate, WindowScores } from "@/lib/api/types";
import {
  analyzedSpan,
  byScore,
  clipHref,
  clipVsStream,
  defaultStretch,
  explain,
  hitMarker,
  markerRows,
  pickWhy,
  pieceGrid,
  piecesIn,
  savedPieces,
  scoredFrom,
  scoresAddUpSignals,
  scoreWords,
  seriesPath,
  smoothSeries,
  topCandidates,
  xOf,
  type ClipPick,
  type Piece,
} from "./how-it-works";

function result(overrides: Partial<AnalysisResult> = {}): AnalysisResult {
  return {
    schema_version: "1.1",
    generated_at: "2026-11-04T12:00:00Z",
    vod: {
      video_id: "9000000001",
      title: "Synthetic",
      broadcaster_id: "1",
      broadcaster_display_name: "user_001",
      duration_s: 100,
      created_at: "2026-11-04T12:00:00Z",
    },
    scorer: { kind: "heuristic", name: "chat_loudness", run_id: null },
    n_viewer_clips_total: 0,
    warnings: [],
    candidates: [],
    ...overrides,
  };
}

function candidate(rank: number, startS: number, endS = startS + 20) {
  return {
    candidate_id: `c${String(rank).padStart(3, "0")}`,
    rank,
    score: 1,
    start_s: startS,
    end_s: endS,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: [],
  } satisfies Candidate;
}

function pick(rank: number, startS: number, endS: number) {
  return {
    rank,
    candidateId: `c${rank}`,
    title: `Clip ${rank}`,
    startS,
    endS,
    peakS: (startS + endS) / 2,
    score: null,
    chatRatio: null,
    louderDb: null,
    measured: null,
    fromViewers: false,
    spaced: true,
    rankScore: 0,
    peakIndex: null,
    source: "discovered",
    displayScore: null,
    grades: [],
    clipCount: 0,
  } satisfies ClipPick;
}

describe("savedPieces and activity comparisons", () => {
  it("falls back to default window/stride and finite duration", () => {
    const pieces = savedPieces({
      vod: { ...result().vod, duration_s: Number.NaN },
      window_scores: {
        start_s: 0,
        window_s: 0,
        stride_s: -1,
        scores: [1, Number.NaN, 3],
        smoothed: [],
        smooth_windows: 0,
        min_gap_s: 0,
        rules_applied: false,
        peak_indices: [],
        kept_peak_indices: [],
        candidate_peaks: [],
      } as WindowScores,
    })!;
    expect(pieces.map((p) => [p.index, p.startS, p.endS, p.score])).toEqual([
      [0, 0, 1, 1],
      [1, 10, 1, 0],
      [2, 20, 1, 3],
    ]);
    expect(
      savedPieces({
        vod: result().vod,
        window_scores: { scores: [] } as never,
      }),
    ).toBeNull();
  });

  it("handles missing, zero-median and silent activity", () => {
    expect(clipVsStream(null, 0, 10)).toEqual({
      chatRatio: null,
      louderDb: null,
    });
    expect(
      clipVsStream({ step_s: 0, chat: [1], loudness: [1] }, 0, 10),
    ).toEqual({ chatRatio: null, louderDb: null });
    expect(
      clipVsStream({ step_s: 1, chat: [0, 0], loudness: [-60, -60] }, 0, 2),
    ).toEqual({ chatRatio: null, louderDb: null });
    expect(
      clipVsStream(
        {
          step_s: 1,
          chat: [1, 2, null, 4],
          loudness: [-60, -40, -30, -20],
        },
        0,
        2,
      ),
    ).toEqual({ chatRatio: 1, louderDb: -10 });
    expect(
      clipVsStream({ step_s: 1, chat: [1], loudness: [null] }, 50, 60),
    ).toEqual({ chatRatio: null, louderDb: null });
  });
});

describe("explain with malformed or sparse results", () => {
  it("handles empty candidates, unknown scorers and missing activity", () => {
    const e = explain(
      result({
        scorer: { kind: "heuristic", name: "brand_new_scorer", run_id: null },
      }),
    );
    expect(e.picks).toEqual([]);
    expect(e.pieces).toBeNull();
    expect(e.chat).toBeNull();
    expect(e.loudness).toBeNull();
    expect(e.scoredFrom).toBe("chat_and_voice");
    expect(e.minGapS).toBe(60);
    expect(e.trace).toBeNull();
    expect(e.pieceCount).toBeGreaterThanOrEqual(1);
  });

  it("keeps candidate order by rank and falls back titles and peaks", () => {
    const e = explain(
      result({
        candidates: [
          { ...candidate(2, 50), title: "  " },
          { ...candidate(1, 10), title: "  Nice  " },
        ],
        window_scores: {
          start_s: 0,
          window_s: 10,
          stride_s: 10,
          scores: [1, 2, 3],
          smoothed: [1, 2, 3],
          smooth_windows: 1,
          min_gap_s: 0,
          rules_applied: false,
          peak_indices: [],
          kept_peak_indices: [],
          candidate_peaks: [
            { candidate_id: "c001", window_index: 99 },
            { candidate_id: "c002", window_index: 1.5 },
          ],
        },
        activity: {
          step_s: 1,
          chat: Array.from({ length: 100 }, (_, i) => (i % 5) + 1),
          loudness: Array.from({ length: 100 }, (_, i) => -30 + (i % 5)),
        },
      }),
    );
    expect(e.picks.map((p) => [p.rank, p.title])).toEqual([
      [1, "Nice"],
      [2, "Moment 2"],
    ]);
    expect(e.picks[0].peakIndex).toBeNull();
    expect(e.minGapS).toBe(0);
    expect(e.picks[0].chatRatio).not.toBeNull();
  });

  it("classifies each scorer name and signal combination", () => {
    const base = result();
    const names: Array<[string, string]> = [
      ["random", "random"],
      ["most_replayed", "most_replayed"],
      ["chat_spike", "chat"],
      ["loudness", "voice"],
      ["chat_loudness", "chat_and_voice"],
    ];
    for (const [name, expected] of names) {
      expect(
        scoredFrom(
          { ...base, scorer: { kind: "heuristic", name, run_id: null } },
          true,
          true,
        ),
      ).toBe(expected);
    }
    expect(
      scoredFrom(
        { ...base, activity: { step_s: 1, chat: [1], loudness: null } },
        true,
        false,
      ),
    ).toBe("chat");
    expect(
      scoredFrom(
        { ...base, activity: { step_s: 1, chat: null, loudness: [0] } },
        false,
        true,
      ),
    ).toBe("voice");
    expect(scoresAddUpSignals({ trainedModel: true, scoredFrom: "chat" })).toBe(
      false,
    );
    expect(
      scoresAddUpSignals({ trainedModel: false, scoredFrom: "most_replayed" }),
    ).toBe(false);
    expect(
      scoresAddUpSignals({ trainedModel: false, scoredFrom: "random" }),
    ).toBe(false);
    expect(
      scoresAddUpSignals({ trainedModel: false, scoredFrom: "chat" }),
    ).toBe(true);
  });
});

describe("stretch, grids and series helpers", () => {
  it("opens on the whole analyzed span when it fits, else around picks", () => {
    expect(defaultStretch([], { startS: 0, endS: 100 }, 600)).toEqual({
      startS: 0,
      endS: 100,
    });
    expect(defaultStretch([], { startS: 50, endS: 5000 }, 600)).toEqual({
      startS: 50,
      endS: 650,
    });
    const span = defaultStretch(
      [pick(1, 1000, 1030), pick(2, 1020, 1050)],
      { startS: 0, endS: 5000 },
      600,
    );
    expect(span.endS - span.startS).toBe(600);
    expect(span.startS).toBeGreaterThanOrEqual(0);
    expect(span.endS).toBeLessThanOrEqual(5000);
    expect(span.startS).toBeLessThanOrEqual(1000);
    expect(span.endS).toBeGreaterThanOrEqual(1030);
    expect(
      defaultStretch([pick(1, 10, 20)], { startS: 0, endS: 100 }, 0),
    ).toEqual({ startS: 0, endS: 0 });
  });

  it("cuts 10-second pieces inside the analyzed span and drops tiny tails", () => {
    expect(
      pieceGrid({ startS: 0, endS: 100 }, { startS: 0, endS: 25 }, 25),
    ).toEqual([
      { index: 0, startS: 0, endS: 10 },
      { index: 1, startS: 10, endS: 20 },
      { index: 2, startS: 20, endS: 25 },
    ]);
    expect(
      pieceGrid({ startS: 0, endS: 100 }, { startS: 0, endS: 24.9 }, 24.9),
    ).toEqual([
      { index: 0, startS: 0, endS: 10 },
      { index: 1, startS: 10, endS: 20 },
    ]);
    expect(
      pieceGrid({ startS: 15, endS: 18 }, { startS: 0, endS: 100 }, 100),
    ).toEqual([{ index: 1, startS: 10, endS: 20 }]);
    expect(
      pieceGrid({ startS: 0, endS: 100 }, { startS: 0, endS: 100 }, Number.NaN),
    ).toEqual([]);
  });

  it("computes analyzed spans from pieces, range, or the whole VOD", () => {
    expect(
      analyzedSpan(result(), [
        { index: 0, startS: 10, endS: 20, score: 1 },
        { index: 1, startS: 20, endS: 30, score: 1 },
      ]),
    ).toEqual({ startS: 10, endS: 30 });
    expect(
      analyzedSpan(
        result({
          analysis_range: { start_s: 20, end_s: 999 },
          vod: { ...result().vod, duration_s: 100 },
        }),
        null,
      ),
    ).toEqual({ startS: 20, endS: 100 });
    expect(
      analyzedSpan(
        result({ analysis_range: { start_s: 90, end_s: 10 } }),
        null,
      ),
    ).toEqual({ startS: 0, endS: 100 });
    expect(
      analyzedSpan(
        result({ analysis_range: { start_s: Number.NaN, end_s: 50 } }),
        null,
      ),
    ).toEqual({ startS: 0, endS: 100 });
    expect(
      analyzedSpan(result({ vod: { ...result().vod, duration_s: 0 } }), null),
    ).toEqual({ startS: 0, endS: 1 });
  });

  it("sorts by score with ties to the earlier piece", () => {
    const pieces: Piece[] = [
      { index: 0, startS: 10, endS: 20, score: 2 },
      { index: 1, startS: 0, endS: 10, score: 2 },
      { index: 2, startS: 30, endS: 40, score: 3 },
    ];
    expect(byScore(pieces).map((p) => p.index)).toEqual([2, 1, 0]);
    expect(pieces.map((p) => p.index)).toEqual([0, 1, 2]);
  });

  it("smooths values while keeping nulls and handling odd windows", () => {
    expect(smoothSeries([1, null, 3], 0)).toEqual([1, null, 3]);
    expect(smoothSeries([1, null, 3], 1)).toEqual([1, null, 3]);
    expect(smoothSeries([1, null, 3], 2)).toEqual([1, null, 3]);
    expect(smoothSeries([0, 10, 20, 30], 3)).toEqual([5, 10, 20, 25]);
    expect(smoothSeries([], 3)).toEqual([]);
    expect(smoothSeries([1, null], Number.NaN)).toEqual([null, null]);
  });

  it("maps times, draws paths and skips null gaps", () => {
    expect(xOf(5, { startS: 0, endS: 10 })).toBe(500);
    expect(xOf(0, { startS: 5, endS: 5 })).toBe(0);
    expect(xOf(0, { startS: 5, endS: 1 })).toBe(0);
    expect(seriesPath([], 1, { startS: 0, endS: 10 })).toBe("");
    expect(seriesPath([0.5], 0, { startS: 0, endS: 10 })).toBe("");
    expect(seriesPath([0.5, null, 0.5], 1, { startS: 0, endS: 3 })).toBe(
      "M166.67 54 M833.33 54",
    );
    expect(
      seriesPath([0.5], 1, { startS: 0, endS: 1 }, { area: true }),
    ).toContain("Z");
  });
});

describe("markers and links", () => {
  it("lays markers into rows preserving input order", () => {
    expect(markerRows([], 10)).toEqual([]);
    expect(markerRows([50, 0, 20, 10], 25)).toEqual([0, 0, 2, 1]);
    expect(markerRows([0, 0], 0)).toEqual([0, 0]);
    expect(markerRows([0, 5], 10)).toEqual([0, 1]);
  });

  it("hits the closest marker inside the radius", () => {
    const markers = [
      { rank: 1, xPx: 10, yPx: 10 },
      { rank: 2, xPx: 10, yPx: 30 },
      { rank: 3, xPx: 30, yPx: 10 },
    ];
    expect(hitMarker([], 10, 10)).toBeNull();
    expect(hitMarker(markers, 10, 10)).toBe(1);
    expect(hitMarker(markers, 10, 24)).toBe(2);
    expect(hitMarker(markers, 20, 10)).toBe(1);
    expect(hitMarker(markers, 100, 100)).toBeNull();
    expect(hitMarker(markers, 10, 10, 0)).toBe(1);
    expect(hitMarker(markers, 11, 10, 0)).toBeNull();
  });

  it("picks the best candidates by rank then start", () => {
    expect(
      topCandidates(
        [candidate(2, 50), candidate(1, 30), candidate(1, 10)],
        10,
      ).map((c) => c.start_s),
    ).toEqual([10, 30, 50]);
  });

  it("writes shareable clip links with encoded IDs", () => {
    expect(clipHref("job a/b", "c 1?x")).toBe(
      "/jobs/job%20a%2Fb/results?clip=c%201%3Fx",
    );
  });
});

describe("words for picks", () => {
  it("describes score bands and measured vs activity reasons", () => {
    expect(scoreWords(3)).toBe("far above normal");
    expect(scoreWords(1)).toBe("above normal");
    expect(scoreWords(0)).toBe("about normal");
    expect(scoreWords(-1)).toBe("quieter than normal");
    const fromViewers = pickWhy({
      ...pick(1, 0, 30),
      fromViewers: true,
      measured: { chatZ: 0.5, voiceZ: 0.1 },
      chatRatio: 2.5,
    });
    expect(fromViewers).toBe(
      "Viewers clipped this, chat 2.5× faster, usual voice",
    );
    expect(
      pickWhy({
        ...pick(1, 0, 30),
        measured: { chatZ: -1, voiceZ: -1 },
      }),
    ).toBe("Chat slower than usual, quieter voice");
    expect(
      pickWhy({
        ...pick(1, 0, 30),
        measured: null,
        chatRatio: 12.4,
        louderDb: 5,
      }),
    ).toBe("Chat 12× faster, louder voice");
    expect(
      pickWhy({
        ...pick(1, 0, 30),
        measured: { chatZ: null, voiceZ: null },
      }),
    ).toBe("Stood out from the rest");
  });

  it("filters pieces by overlap with half-open spans", () => {
    const pieces: Piece[] = [
      { index: 0, startS: 0, endS: 10, score: 1 },
      { index: 1, startS: 10, endS: 20, score: 1 },
      { index: 2, startS: 20, endS: 30, score: 1 },
    ];
    expect(
      piecesIn(pieces, { startS: 10, endS: 20 }).map((p) => p.index),
    ).toEqual([1]);
    expect(piecesIn(pieces, { startS: 10, endS: 10 })).toEqual([]);
  });
});
