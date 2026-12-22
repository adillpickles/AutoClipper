import { describe, expect, it } from "vitest";

import type { WindowScores } from "@/lib/api/types";
import type { Explanation, ClipPick } from "./how-it-works";
import {
  dbOf,
  factorWords,
  fixed,
  hasSignals,
  louderWords,
  pieceMath,
  roundedSum,
  ruleWords,
  scoreLadder,
  scorePoints,
  skippedPeaks,
  type PieceMath,
} from "./how-it-works-math";

function trace(overrides: Partial<WindowScores> = {}): WindowScores {
  return {
    start_s: 0,
    window_s: 10,
    stride_s: 10,
    scores: [1, 2, 3, 4],
    smoothed: [1, 2, 3, 4],
    smooth_windows: 3,
    min_gap_s: 60,
    rules_applied: false,
    peak_indices: [1, 2],
    kept_peak_indices: [1],
    candidate_peaks: [],
    ...overrides,
  };
}

function math(overrides: Partial<PieceMath> = {}): PieceMath {
  return {
    index: 0,
    startS: 0,
    endS: 10,
    chat: { value: 1, z: 0.5, mean: 1, std: 0.5 },
    loudness: { value: 0.1, z: 0.25, mean: 0.1, std: 0.02 },
    base: 0.75,
    ruled: 0.75,
    clips: 0,
    final: 0.75,
    rule: null,
    ...overrides,
  };
}

function pick(rank: number, startS: number, endS: number, rankScore = 1) {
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
    rankScore,
    peakIndex: null,
    source: "discovered",
    displayScore: null,
    grades: [],
    clipCount: 0,
  } satisfies ClipPick;
}

describe("number formatting under hostile inputs", () => {
  it("never prints negative zero at any decimal count", () => {
    expect(fixed(-0.4, 0)).toBe("0");
    expect(fixed(-0.001, 0)).toBe("0");
    expect(fixed(-0.4, 1)).toBe("-0.4");
    expect(fixed(-0.001, 2)).toBe("0.00");
    expect(fixed(0, 0)).toBe("0");
    expect(fixed(1.25, 1)).toBe("1.3");
  });

  it("rounds parts to the total and never prints negative zero at 0 decimals", () => {
    expect(roundedSum([0.4, 0.4], 0.8, 0)).toEqual({
      parts: ["1", "0"],
      total: "1",
    });
    expect(roundedSum([-0.4], -0.4, 0)).toEqual({
      parts: ["0"],
      total: "0",
    });
    expect(roundedSum([], 0)).toEqual({ parts: [], total: "0.00" });
    expect(roundedSum([1.004, 2.003], 3.007)).toEqual({
      parts: ["1.01", "2.00"],
      total: "3.01",
    });
    expect(roundedSum([-0.001, 0.5], 0.499)).toEqual({
      parts: ["0.00", "0.50"],
      total: "0.50",
    });
  });

  it("treats non-finite readings as silence in dB helpers", () => {
    expect(dbOf(0)).toBeNull();
    expect(dbOf(-1)).toBeNull();
    expect(dbOf(Number.NaN)).toBeNull();
    expect(dbOf(Infinity)).toBeNull();
    expect(dbOf(0.1)).toBeCloseTo(-20, 9);
    expect(louderWords(null, 0.1)).toBe("silent");
    expect(louderWords(0, 0.1)).toBe("silent");
    expect(louderWords(Number.NaN, 0.1)).toBe("silent");
    expect(louderWords(0.1, 0)).toBe("louder than usual");
    expect(louderWords(0.1, Number.NaN)).toBe("louder than usual");
    expect(louderWords(0.1, 0.1)).toBe("as loud as usual");
    expect(louderWords(0.251, 0.097)).toBe("8 dB louder than usual");
    expect(louderWords(0.097, 0.251)).toBe("8 dB quieter than usual");
  });

  it("formats rule flags and factors defensively", () => {
    expect(ruleWords([])).toBe("");
    expect(ruleWords(["stream_start", "new_rule"])).toBe(
      "near the stream’s start and new rule",
    );
    expect(factorWords(0.5)).toBe("half");
    expect(factorWords(0.25)).toBe("a quarter");
    expect(factorWords(0.3)).toBe("30%");
    expect(factorWords(0)).toBe("0%");
  });
});

describe("pieceMath and scorePoints edge cases", () => {
  it("returns null for missing traces and bad indexes", () => {
    expect(pieceMath(null, 0, 100)).toBeNull();
    expect(pieceMath(trace(), -1, 100)).toBeNull();
    expect(pieceMath(trace(), 4, 100)).toBeNull();
    expect(pieceMath(trace(), Number.NaN, 100)).toBeNull();
    expect(pieceMath(trace(), 1.5, 100)).toBeNull();
  });

  it("clamps the last piece and reads sparse optional series as null", () => {
    const m = pieceMath(trace({ scores: [1, 2, 3, 4] }), 3, 35)!;
    expect(m).toMatchObject({ startS: 30, endS: 35, base: 4, final: 4 });
    expect(m.chat).toBeNull();
    expect(m.loudness).toBeNull();
    expect(hasSignals(m)).toBe(false);
    const withSignals = pieceMath(
      trace({
        signals: {
          chat_rate: [1, null, 3, 4],
          chat_z: [0.5, null, 1.5, 2],
          chat_mean: 1,
          chat_std: 0.5,
          loudness: null,
          loudness_z: null,
          loudness_mean: null,
          loudness_std: null,
        },
      }),
      1,
      100,
    )!;
    expect(withSignals.chat).toEqual({
      value: null,
      z: null,
      mean: 1,
      std: 0.5,
    });
    expect(withSignals.loudness).toBeNull();
    expect(hasSignals(withSignals)).toBe(true);
  });

  it("computes score points with no signals, one signal, and missing readings", () => {
    const none = scorePoints(
      math({ chat: null, loudness: null, base: 2.5 }),
      "chat_and_voice",
    );
    expect(none.parts).toEqual([]);
    expect(none.shownTotal).toBe("2.50");
    expect([none.lo, none.hi]).toEqual([0, 2.5]);

    const chatOnly = scorePoints(
      math({ loudness: null, base: 0.5 }),
      "chat_and_voice",
    );
    expect(chatOnly.parts).toHaveLength(1);
    expect(chatOnly.parts[0].shown).toBe("+0.50");

    const missing = scorePoints(
      math({
        chat: { value: null, z: null, mean: 1, std: 1 },
        loudness: { value: 0.1, z: -0.4, mean: 0.1, std: 0.1 },
        base: -0.4,
      }),
      "chat_and_voice",
    );
    expect(missing.parts[0]).toMatchObject({
      kind: "chat",
      points: 0,
      shown: "0.00",
    });
    expect(missing.parts[1]).toMatchObject({
      kind: "voice",
      points: -0.4,
      shown: "−0.40",
    });
    expect(missing.shownTotal).toBe("−0.40");
  });
});

describe("skippedPeaks and scoreLadder edge cases", () => {
  it("returns nothing without picks or with non-finite pick scores", () => {
    const e = {
      trace: trace(),
      picks: [],
    } as unknown as Explanation;
    expect(skippedPeaks(e)).toEqual([]);
    const bad = {
      trace: trace(),
      picks: [pick(1, 10, 20, Number.NaN)],
    } as unknown as Explanation;
    expect(skippedPeaks(bad)).toEqual([]);
    expect(skippedPeaks({ ...e, trace: null } as Explanation)).toEqual([]);
  });

  it("ignores malformed peak indices and sorts ties deterministically", () => {
    const e = {
      trace: trace({
        scores: [1, 2, 3, 4],
        peak_indices: [1, 2, 99],
        kept_peak_indices: [1],
        base_scores: null,
        rule_adjustments: null,
      }),
      picks: [pick(1, 10, 20, 2)],
    } as unknown as Explanation;
    expect(skippedPeaks(e)).toEqual([]);
  });

  it("orders the ladder by rank and keeps the first of equal ranks", () => {
    expect(scoreLadder([])).toEqual([]);
    const ladder = scoreLadder([
      pick(2, 20, 40, 2),
      pick(1, 0, 30, 3),
      pick(1, 50, 80, 4),
    ]);
    expect(ladder.map((l) => [l.rank, l.score])).toEqual([
      [1, 3],
      [1, 4],
      [2, 2],
    ]);
  });
});
