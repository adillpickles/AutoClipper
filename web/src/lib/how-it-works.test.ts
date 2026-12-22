import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { AnalysisResult, Candidate } from "@/lib/api/types";
import {
  analyzedSpan,
  byScore,
  clipHref,
  clipVsStream,
  defaultStretch,
  explain,
  gradeParts,
  hitMarker,
  markerRows,
  pickWhy,
  pieceGrid,
  savedPieces,
  scoredFrom,
  scoresAddUpSignals,
  scoreWords,
  seriesPath,
  shareHeight,
  shareScore,
  shareWords,
  smoothSeries,
  type ClipPick,
} from "@/lib/how-it-works";
import { MODEL_ROWS, wholePercent } from "@/lib/how-it-works-data";
import type { Grade, ShownFamily, SignalGrade } from "@/lib/score";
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
    measured: null,
    fromViewers: false,
    spaced: true,
    rankScore: 0,
    peakIndex: null,
    source: "discovered",
    displayScore: null,
    grades: [],
    clipCount: 0,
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
    expect(e.analyzed).toEqual({ startS: 0, endS: 256 });
    expect(e.picks.map((p) => p.fromViewers)).toEqual(
      RESULT.candidates.map((c) => c.source === "viewer_clips"),
    );
  });

  it("explains the clips the app made: 5, 13 or the number chosen last", () => {
    const made = (clip_count: number, chosen?: number) =>
      explain(
        {
          ...RESULT,
          clip_count,
          window_scores: null,
          candidates: Array.from({ length: 30 }, (_, i) =>
            candidate(i + 1, i * 8),
          ),
        },
        chosen,
      ).picks.length;
    expect(made(5)).toBe(5);
    expect(made(13)).toBe(13);
    expect(made(13, 7)).toBe(7);
  });

  it("keeps ten clips of a result saved without a clip count", () => {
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

describe("spacing and scorer", () => {
  it("promises spacing only for saved score peaks", () => {
    const viewer = {
      ...RESULT,
      candidates: RESULT.candidates.map((c) =>
        c.rank === 2 ? { ...c, source: "viewer_clips" as const } : c,
      ),
    };
    expect(explain(viewer).picks.map((p) => p.spaced)).toEqual([
      true,
      false,
      true,
      true,
    ]);
    // An older result saved no peaks: its clip middles aren't known to be spaced.
    expect(
      explain({ ...RESULT, window_scores: null }).picks.some((p) => p.spaced),
    ).toBe(false);
  });

  it("names what the scorer scored from", () => {
    const named = (name: string, kind = "heuristic") => ({
      ...RESULT,
      scorer: { kind: kind as "heuristic", name, run_id: null },
    });
    expect(scoredFrom(named("loudness"), true, true)).toBe("voice");
    expect(scoredFrom(named("chat_spike"), true, true)).toBe("chat");
    expect(scoredFrom(named("random"), true, true)).toBe("random");
    // A YouTube video ranked by Most replayed: never its voice, even with audio measured (#376).
    expect(scoredFrom(named("most_replayed"), false, true)).toBe(
      "most_replayed",
    );
    expect(scoredFrom(named("no_signals"), false, false)).toBe("no_signals");
    expect(
      scoresAddUpSignals({ trainedModel: false, scoredFrom: "most_replayed" }),
    ).toBe(false);
    expect(
      scoresAddUpSignals({ trainedModel: false, scoredFrom: "no_signals" }),
    ).toBe(false);
    expect(
      scoresAddUpSignals({ trainedModel: false, scoredFrom: "voice" }),
    ).toBe(true);
    expect(scoredFrom(named("chat_loudness"), true, true)).toBe(
      "chat_and_voice",
    );
    // The default degrades to the one signal the result measured.
    expect(scoredFrom(named("chat_loudness"), false, true)).toBe("voice");
    expect(scoredFrom(named("mock", "mock"), true, false)).toBe("chat");
    // Without activity there's nothing to narrow it by.
    expect(
      scoredFrom({ ...named("chat_loudness"), activity: null }, false, false),
    ).toBe("chat_and_voice");
    const model = explain({
      ...RESULT,
      scorer: { kind: "trained_model", name: "lightgbm", run_id: "r1" },
    });
    expect([model.scoredFrom, model.trainedModel]).toEqual([
      "chat_and_voice",
      true,
    ]);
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
    expect(defaultStretch([pick(1, 10, 40)], { startS: 0, endS: 300 })).toEqual(
      {
        startS: 0,
        endS: 300,
      },
    );
  });

  it("always holds clip 1, then as many others as fit", () => {
    const picks = [
      pick(1, 5000, 5040),
      pick(2, 5300, 5340),
      pick(3, 100, 130),
      pick(4, 200, 230),
      pick(5, 300, 330),
    ];
    const span = defaultStretch(picks, { startS: 0, endS: 8000 }, 600);
    expect(span.endS - span.startS).toBe(600);
    expect(span.startS).toBeLessThanOrEqual(5000);
    expect(span.endS).toBeGreaterThanOrEqual(5340);
  });

  it("is the whole analyzed part when that is short", () => {
    expect(
      defaultStretch([pick(1, 4262, 4300)], { startS: 4205, endS: 4359 }),
    ).toEqual({ startS: 4205, endS: 4359 });
  });

  it("stays inside the stream", () => {
    const span = defaultStretch(
      [pick(1, 7950, 7990)],
      { startS: 0, endS: 8000 },
      600,
    );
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
    expect(
      pickWhy({ ...pick(3, 0, 1), fromViewers: true, chatRatio: 2.2 }),
    ).toBe("Viewers clipped this, chat 2.2× faster");
  });

  it("uses the clip's saved peak piece when the result has one", () => {
    const saved = (chatZ: number | null, voiceZ: number | null) => ({
      ...pick(1, 0, 30),
      measured: { chatZ, voiceZ },
    });
    // 7.4/s against 4.94/s is 1.497×: shown as 1.5×, like "7.4/s vs 4.9/s" in its steps.
    expect(pickWhy({ ...saved(0.73, 5.36), chatRatio: 7.4 / 4.94 })).toBe(
      "Chat 1.5× faster, louder voice",
    );
    expect(pickWhy({ ...saved(0.3, 0.1), chatRatio: 1.02 })).toBe(
      "Chat a bit faster, usual voice",
    );
    expect(pickWhy({ ...saved(0.1, -0.6), chatRatio: 1.4 })).toBe(
      "Chat at its usual speed, quieter voice",
    );
    expect(pickWhy({ ...saved(-1, null), chatRatio: 0.5 })).toBe(
      "Chat slower than usual",
    );
    // The activity-bin dB is ignored: the saved voice reading decides.
    expect(pickWhy({ ...saved(null, 0.2), louderDb: 9 })).toBe("Usual voice");
  });

  it("reads clip lines from the saved peak piece", () => {
    const ws = RESULT.window_scores!;
    const e = explain({
      ...RESULT,
      window_scores: {
        ...ws,
        signals: {
          chat_rate: ws.scores.map(() => 3),
          chat_z: ws.scores.map(() => 2),
          chat_mean: 2,
          chat_std: 0.5,
          loudness: ws.scores.map(() => 0.2),
          loudness_z: ws.scores.map(() => 0),
          loudness_mean: 0.1,
          loudness_std: 0.1,
        },
      },
    });
    expect(e.picks[0].measured).toEqual({ chatZ: 2, voiceZ: 0 });
    expect(e.picks[0].chatRatio).toBe(1.5);
    expect(e.picks[0].louderDb).toBeCloseTo(20 * Math.log10(2), 9);
    expect(pickWhy(e.picks[0])).toBe("Chat 1.5× faster, usual voice");
    // Older results keep the activity-bin comparison.
    expect(explain(RESULT).picks[0].measured).toBeNull();
  });

  it("puts a score in plain words", () => {
    expect(scoreWords(3.2)).toBe("far above normal");
    expect(scoreWords(1)).toBe("above normal");
    expect(scoreWords(0)).toBe("about normal");
    expect(scoreWords(-2)).toBe("quieter than normal");
    expect(scoreWords(-1.5, "chat")).toBe("below normal");
    expect(scoreWords(-1.5, "voice")).toBe("quieter than normal");
  });

  it("explains picks from what the scorer actually used", () => {
    const noisy = {
      ...pick(1, 0, 30),
      rankScore: 0.62,
      chatRatio: 5,
      louderDb: 8,
      measured: { chatZ: 3, voiceZ: 2.5 },
    };
    expect(pickWhy(noisy, "most_replayed")).toBe(
      "Replayed 62% as much as the top part",
    );
    expect(pickWhy({ ...noisy, rankScore: Number.NaN }, "most_replayed")).toBe(
      "Viewers replayed this",
    );
    expect(pickWhy(noisy, "random")).toBe("Picked at random");
    expect(pickWhy({ ...noisy, fromViewers: true }, "no_signals")).toBe(
      "Viewers clipped this",
    );
    expect(pickWhy(noisy, "voice")).toBe("Louder voice");
    expect(pickWhy(noisy, "chat")).toBe("Chat 5× faster");
    expect(pickWhy({ ...noisy, measured: null }, "voice")).toBe("Louder voice");
    expect(pickWhy({ ...noisy, measured: null }, "chat")).toBe(
      "Chat 5× faster",
    );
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
    const whole = { startS: 0, endS: 42 };
    expect(pieceGrid({ startS: 15, endS: 45 }, whole, 42)).toEqual([
      { index: 1, startS: 10, endS: 20 },
      { index: 2, startS: 20, endS: 30 },
      { index: 3, startS: 30, endS: 40 },
    ]);
    // A 6 s last piece counts; one under 5 s wouldn't.
    expect(
      pieceGrid({ startS: 0, endS: 46 }, { startS: 0, endS: 46 }, 46).map(
        (p) => p.endS,
      ),
    ).toEqual([10, 20, 30, 40, 46]);
  });

  it("numbers a ranged part's pieces from its first whole piece", () => {
    // 1:10:05–1:12:39: VOD-aligned pieces wholly inside, 4210 to 4350.
    const analyzed = { startS: 4205, endS: 4359 };
    const grid = pieceGrid(analyzed, analyzed, 7873);
    expect(grid).toHaveLength(14);
    expect(grid[0]).toEqual({ index: 0, startS: 4210, endS: 4220 });
    expect(grid[13]).toEqual({ index: 13, startS: 4340, endS: 4350 });
  });

  it("finds the analyzed part", () => {
    const vod = { ...RESULT.vod, duration_s: 7873 };
    expect(
      analyzedSpan(
        { vod, analysis_range: { start_s: 4205, end_s: 4359 } },
        null,
      ),
    ).toEqual({ startS: 4205, endS: 4359 });
    expect(analyzedSpan({ vod, analysis_range: null }, null)).toEqual({
      startS: 0,
      endS: 7873,
    });
    const pieces = [
      { index: 0, startS: 4210, endS: 4220, score: 0 },
      { index: 1, startS: 4220, endS: 4230, score: 0 },
    ];
    expect(analyzedSpan({ vod, analysis_range: null }, pieces)).toEqual({
      startS: 4210,
      endS: 4230,
    });
  });

  it("hits the drawn marker, row first, before anything else", () => {
    // Clip 7 on row 0 and clip 10 on row 1 at almost the same x (a phone, whole stream).
    const markers = [
      { rank: 7, xPx: 100, yPx: 44 },
      { rank: 10, xPx: 103, yPx: 68 },
    ];
    expect(hitMarker(markers, 106, 44)).toBe(7);
    expect(hitMarker(markers, 106, 66)).toBe(10);
    expect(hitMarker(markers, 106, 140)).toBeNull();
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
  type Saved = { mean: number; low: number; high: number };
  const { blind, clips_dev: development } = JSON.parse(
    readFileSync(
      join(
        __dirname,
        "../../../experiments/exp-012-better-ranking/metrics.json",
      ),
      "utf8",
    ),
  ) as {
    clips_dev: { population: Record<string, unknown> };
    blind: {
      population: Record<string, unknown>;
      models: Record<
        string,
        Record<
          string,
          {
            top_clip_recall_at_10: Saved;
            gain: {
              top_clip_recall_at_10: { better: number; worse: number };
            };
          }
        >
      >;
    };
  };

  it("shows exactly the numbers saved by the experiment", () => {
    expect(MODEL_ROWS).toHaveLength(Object.keys(blind.models).length);
    for (const row of MODEL_ROWS) {
      for (const [estimate, chat] of [
        [row.topClips, "100"],
        [row.quietChat, "5"],
      ] as const) {
        const saved = blind.models[row.key][chat].top_clip_recall_at_10;
        expect(estimate, row.key).toEqual({
          mean: saved.mean,
          ciLow: saved.low,
          ciHigh: saved.high,
        });
      }
    }
  });

  it("matches the counts the page states in words", () => {
    expect(blind.population).toMatchObject({ vods: 30, streamers: 10 });
    expect(development.population).toMatchObject({ vods: 116, streamers: 36 });
    expect(blind.models.pick["100"].gain.top_clip_recall_at_10).toMatchObject({
      better: 6,
      worse: 3,
    });
  });

  it("rounds to the whole percents on the page", () => {
    expect(
      MODEL_ROWS.map((r) => [
        wholePercent(r.topClips.mean),
        wholePercent(r.quietChat.mean),
      ]),
    ).toEqual([
      [6, 6],
      [25, 18],
      [28, 14],
      [34, 26],
    ]);
  });

  it("marks the app's model and its fallback", () => {
    expect(
      MODEL_ROWS.filter((r) => r.role).map((r) => [r.key, r.role]),
    ).toEqual([
      ["rules", "fallback"],
      ["pick", "app"],
    ]);
  });
});

describe("scores that say what share of the stream a piece beats", () => {
  it("draws only the better half, tallest for the best, in the same order", () => {
    expect(shareHeight(0.2, 1)).toBe(0);
    expect(shareHeight(0.5, 1)).toBe(0);
    expect(shareHeight(1, 1)).toBe(1);
    expect(shareHeight(1.2, 1.2)).toBe(1);
    const heights = [0.6, 0.8, 0.95, 0.99].map((s) => shareHeight(s, 1));
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    expect(heights[1]).toBeLessThan(0.3);
    expect(heights[3]).toBeGreaterThan(0.9);
  });

  it("never rounds a share up to all of the stream", () => {
    expect(shareWords(0.9876)).toBe("98.7%");
    expect(shareWords(0.99996)).toBe("99.9%");
    expect(shareWords(0.5)).toBe("50%");
  });
});

describe("shareScore", () => {
  it("never rounds a share up to 1, and its parts add up", () => {
    expect(shareScore({ ruled: 0.9996, clips: 0 }).total).toBe("0.999");
    expect(shareScore({ ruled: 0.9978, clips: 0.095 })).toEqual({
      share: "0.997",
      clips: "0.095",
      total: "1.092",
    });
  });
});

describe("gradeParts", () => {
  const grade = (family: ShownFamily, letter: Grade): SignalGrade => ({
    family,
    label: "Chat",
    grade: letter,
    reason: "",
  });

  it("weighs chat, audio and viewer clips 45, 30 and 25", () => {
    expect(
      gradeParts([
        grade("chat", "A"),
        grade("audio", "D"),
        grade("viewer_clips", "B"),
      ]).map((p) => p.percent),
    ).toEqual([45, 30, 25]);
  });

  it("leaves out a grade that isn't available and scales the others up", () => {
    expect(
      gradeParts([
        grade("chat", "A"),
        grade("audio", "C"),
        grade("viewer_clips", "–"),
      ]).map((p) => [p.family, p.percent]),
    ).toEqual([
      ["chat", 60],
      ["audio", 40],
    ]);
  });

  it("adds up to 100 for a YouTube replay with a curve, chat and audio", () => {
    expect(
      gradeParts([
        grade("most_replayed", "A"),
        grade("chat", "B"),
        grade("audio", "D"),
      ]).map((p) => p.percent),
    ).toEqual([37.5, 37.5, 25]);
  });
});
