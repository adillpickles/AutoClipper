import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { AnalysisResult, Candidate } from "@/lib/api/types";
import {
  byScore,
  clipHref,
  clipVsStream,
  defaultStretch,
  explain,
  markerRows,
  pickWhy,
  pieceGrid,
  savedPieces,
  scoreWords,
  seriesPath,
  smoothSeries,
  type ClipPick,
} from "@/lib/how-it-works";
import { MODEL_ROWS, wholePercent } from "@/lib/how-it-works-data";
import synthetic from "@/test/how-it-works-synthetic-result.json";

const RESULT = synthetic as unknown as AnalysisResult;

function pick(rank: number, startS: number, endS: number): ClipPick {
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
  };
}

function candidate(rank: number, startS: number): Candidate {
  return {
    candidate_id: `c${String(rank).padStart(3, "0")}`,
    rank,
    score: 1,
    start_s: startS,
    end_s: startS + 30,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: [],
  };
}

describe("savedPieces", () => {
  it("places each saved score on the VOD and clamps the last piece to its end", () => {
    const pieces = savedPieces({
      vod: { ...RESULT.vod, duration_s: 255 },
      window_scores: RESULT.window_scores,
    })!;
    expect(pieces).toHaveLength(26);
    expect(pieces[0]).toMatchObject({ index: 0, startS: 0, endS: 10 });
    expect(pieces[7].score).toBeCloseTo(3.2813, 3);
    expect(pieces[25]).toMatchObject({ startS: 250, endS: 255 });
  });

  it("is null without saved scores", () => {
    expect(savedPieces({ vod: RESULT.vod, window_scores: null })).toBeNull();
  });
});

describe("explain", () => {
  it("takes the top clips by rank with their saved peak piece", () => {
    const e = explain(RESULT);
    expect(e.pieceCount).toBe(26);
    expect(e.picks.map((p) => p.rank)).toEqual([1, 2, 3, 4]);
    // c001's peak is window 7: [70, 80).
    expect(e.picks[0].peakS).toBe(75);
    expect(e.picks[0].score).toBeCloseTo(3.2813, 3);
    expect(e.picks[0].title).toBe("Loud audio & laughing chat");
    expect(e.minGapS).toBe(60);
  });

  it("keeps at most ten clips", () => {
    const many = {
      ...RESULT,
      window_scores: null,
      candidates: Array.from({ length: 14 }, (_, i) =>
        candidate(14 - i, i * 15),
      ),
    };
    const e = explain(many);
    expect(e.picks.map((p) => p.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // Without saved scores, a clip's peak is its middle.
    expect(e.picks[0].peakS).toBe(13 * 15 + 15);
    expect(e.pieces).toBeNull();
    expect(e.pieceCount).toBe(RESULT.n_windows);
  });

  it("handles a result with no clips and no activity", () => {
    const e = explain({
      ...RESULT,
      candidates: [],
      activity: null,
      window_scores: null,
      n_windows: null,
    });
    expect(e.picks).toEqual([]);
    expect(e.chat).toBeNull();
    expect(e.loudness).toBeNull();
    expect(e.pieceCount).toBe(26);
  });
});

describe("clipVsStream", () => {
  it("compares the clip's busiest chat with the stream's median", () => {
    // Chat median is 0.6 msg/s; c001 spans bins 4..8, whose busiest is 11.8.
    const { chatRatio } = clipVsStream(RESULT.activity, 47.39, 90);
    expect(chatRatio).toBeCloseTo(11.8 / 0.6, 5);
  });

  it("measures loudness above the median, ignoring digital silence", () => {
    const activity = {
      step_s: 10,
      chat: null,
      loudness: [-60, -60, -60, -30, -30, -30, -20],
    };
    expect(clipVsStream(activity, 60, 70).louderDb).toBeCloseTo(10, 5);
    expect(clipVsStream(activity, 60, 70).chatRatio).toBeNull();
  });

  it("is empty without activity", () => {
    expect(clipVsStream(null, 0, 10)).toEqual({
      chatRatio: null,
      louderDb: null,
    });
  });
});

describe("defaultStretch", () => {
  it("is the whole stream when it is short", () => {
    expect(defaultStretch([pick(1, 10, 40)], 300)).toEqual({
      startS: 0,
      endS: 300,
    });
  });

  it("always holds clip 1, then as many others as fit", () => {
    const picks = [
      pick(1, 5000, 5040),
      pick(2, 5300, 5340),
      pick(3, 100, 130),
      pick(4, 200, 230),
      pick(5, 300, 330),
    ];
    const span = defaultStretch(picks, 8000, 600);
    expect(span.endS - span.startS).toBe(600);
    expect(span.startS).toBeLessThanOrEqual(5000);
    expect(span.endS).toBeGreaterThanOrEqual(5340);
  });

  it("stays inside the stream", () => {
    const span = defaultStretch([pick(1, 7950, 7990)], 8000, 600);
    expect(span).toEqual({ startS: 7400, endS: 8000 });
  });
});

describe("words", () => {
  it("says why a clip stood out", () => {
    expect(pickWhy({ ...pick(3, 0, 1), chatRatio: 4.04, louderDb: 6 })).toBe(
      "Chat 4× faster, louder voice",
    );
    expect(pickWhy({ ...pick(3, 0, 1), chatRatio: 19.7, louderDb: 0.5 })).toBe(
      "Chat 20× faster, usual voice",
    );
    expect(pickWhy({ ...pick(3, 0, 1), chatRatio: 1.1, louderDb: null })).toBe(
      "Chat at its usual speed",
    );
    expect(pickWhy(pick(3, 0, 1))).toBe("Stood out from the rest");
  });

  it("puts a score in plain words", () => {
    expect(scoreWords(3.2)).toBe("far above normal");
    expect(scoreWords(1)).toBe("above normal");
    expect(scoreWords(0)).toBe("about normal");
    expect(scoreWords(-2)).toBe("quieter than normal");
  });
});

describe("helpers", () => {
  it("orders pieces by score, ties to the earlier one", () => {
    const pieces = [
      { index: 0, startS: 0, endS: 10, score: 1 },
      { index: 1, startS: 10, endS: 20, score: 3 },
      { index: 2, startS: 20, endS: 30, score: 1 },
    ];
    expect(byScore(pieces).map((p) => p.index)).toEqual([1, 0, 2]);
  });

  it("cuts a span into 10-second pieces that stop at the VOD's end", () => {
    expect(pieceGrid({ startS: 15, endS: 45 }, 42)).toEqual([
      { startS: 10, endS: 20 },
      { startS: 20, endS: 30 },
      { startS: 30, endS: 40 },
      { startS: 40, endS: 42 },
    ]);
  });

  it("stacks markers that would overlap into rows", () => {
    expect(markerRows([0, 10, 100, 20, 300], 26)).toEqual([0, 1, 0, 2, 0]);
  });

  it("smooths without inventing points", () => {
    expect(smoothSeries([0, 3, null, 3], 3)).toEqual([1.5, 1.5, null, 3]);
    expect(smoothSeries([1, 2], 1)).toEqual([1, 2]);
  });

  it("breaks the drawn line where nothing was measured", () => {
    const path = seriesPath([0, 1, null, 1], 10, { startS: 0, endS: 40 });
    expect(path.match(/M/g)).toHaveLength(2);
  });

  it("links a clip to Results", () => {
    expect(clipHref("job 1", "c001")).toBe("/jobs/job%201/results?clip=c001");
  });
});

describe("model comparison", () => {
  const metrics = JSON.parse(
    readFileSync(
      join(__dirname, "../../../experiments/exp-006-lightgbm/metrics.json"),
      "utf8",
    ),
  ) as {
    scorers: Record<
      string,
      {
        metrics: Record<
          "hit_rate_at_10" | "top_clip_recall_at_10",
          { mean: number; ci_low: number; ci_high: number }
        >;
      }
    >;
  };

  it("shows exactly the numbers saved by the experiment", () => {
    for (const row of MODEL_ROWS) {
      const saved = metrics.scorers[row.key]?.metrics;
      expect(saved, row.key).toBeDefined();
      for (const [estimate, metric] of [
        [row.hitRate, saved.hit_rate_at_10],
        [row.topClips, saved.top_clip_recall_at_10],
      ] as const) {
        expect(estimate, row.key).toEqual({
          mean: metric.mean,
          ciLow: metric.ci_low,
          ciHigh: metric.ci_high,
        });
      }
    }
  });

  it("rounds to the whole percents on the page", () => {
    expect(MODEL_ROWS.map((r) => wholePercent(r.hitRate.mean))).toEqual([
      81, 76, 86, 84, 86, 89,
    ]);
    expect(MODEL_ROWS.map((r) => wholePercent(r.topClips.mean))).toEqual([
      13, 19, 14, 20, 36, 27,
    ]);
  });

  it("marks only chat + loudness as what the app builds on", () => {
    expect(MODEL_ROWS.filter((r) => r.appBasis).map((r) => r.key)).toEqual([
      "chat_loudness",
    ]);
  });
});
