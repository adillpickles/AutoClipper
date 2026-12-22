import { describe, expect, it } from "vitest";

import type { AnalysisResult, WindowScores } from "@/lib/api/types";
import { explain } from "@/lib/how-it-works";
import {
  dbOf,
  factorWords,
  fixed,
  hasSignals,
  louderWords,
  pieceMath,
  roundedSum,
  scorePoints,
  ruleWords,
  scoreLadder,
  skippedPeaks,
} from "@/lib/how-it-works-math";
import synthetic from "@/test/how-it-works-synthetic-result.json";

const RESULT = synthetic as unknown as AnalysisResult;
const WS = RESULT.window_scores!;

/** The fixture with the numbers each score came from: window 7 lowered, window 16 dropped. */
function traced(): WindowScores {
  const base = WS.scores.map((s, i) => (i === 7 ? 7.4 : s));
  return {
    ...WS,
    peak_indices: [0, 7, 15, 16, 22],
    kept_peak_indices: [0, 7, 15, 22],
    base_scores: base,
    rules_median: -0.86,
    rule_adjustments: [
      { window_index: 7, flags: ["stream_start"], factor: 0.5 },
    ],
    signals: {
      chat_rate: base.map((b) => 1 + b / 2),
      chat_z: base.map((b) => b - 0.5),
      chat_mean: 1,
      chat_std: 0.5,
      loudness: base.map((_, i) => (i === 3 ? null : 0.11)),
      loudness_z: base.map((_, i) => (i === 3 ? null : 0.5)),
      loudness_mean: 0.1,
      loudness_std: 0.02,
    },
  };
}

describe("pieceMath", () => {
  it("reads one piece's saved numbers and the rule that lowered it", () => {
    const m = pieceMath(traced(), 7, 256)!;
    expect(m).toMatchObject({ index: 7, startS: 70, endS: 80, base: 7.4 });
    expect(m.final).toBe(WS.scores[7]);
    expect(m.chat).toEqual({ value: 4.7, z: 6.9, mean: 1, std: 0.5 });
    expect(m.loudness).toEqual({ value: 0.11, z: 0.5, mean: 0.1, std: 0.02 });
    expect(m.rule).toEqual({
      flags: ["stream_start"],
      factor: 0.5,
      median: -0.86,
    });
    expect(hasSignals(m)).toBe(true);
  });

  it("separates what viewer clips added from the rules", () => {
    const clip_points = WS.scores.map((_, i) => (i === 7 ? 1.25 : 0));
    const m = pieceMath({ ...traced(), clip_points }, 7, 256)!;
    expect(m.clips).toBe(1.25);
    expect(m.ruled).toBeCloseTo(WS.scores[7] - 1.25);
    expect(m.final).toBe(WS.scores[7]);
    // Results without clip points (none on the stream, or saved before them) add nothing.
    expect(pieceMath(traced(), 7, 256)).toMatchObject({
      clips: 0,
      ruled: WS.scores[7],
    });
  });

  it("keeps a missing reading as null and clamps the last piece", () => {
    expect(pieceMath(traced(), 3, 256)!.loudness).toMatchObject({
      value: null,
      z: null,
    });
    expect(pieceMath(traced(), 25, 255)).toMatchObject({
      startS: 250,
      endS: 255,
    });
  });

  it("shows less on older results", () => {
    const old = pieceMath(WS, 7, 256)!;
    expect(old.base).toBe(old.final);
    expect(old.rule).toBeNull();
    expect(hasSignals(old)).toBe(false);
    expect(pieceMath(null, 7, 256)).toBeNull();
    expect(pieceMath(WS, 99, 256)).toBeNull();
    expect(pieceMath(WS, -1, 256)).toBeNull();
  });
});

describe("words and numbers", () => {
  it("rounds parts so they add up to the shown total", () => {
    // 1.00 + 2.00 shows 3.00, not 3.01: the part nearer its rounding edge takes the 0.01.
    expect(roundedSum([1.004, 2.003], 3.007)).toEqual({
      parts: ["1.01", "2.00"],
      total: "3.01",
    });
    // A part between −1 and 0 keeps its sign.
    expect(roundedSum([-0.4, 1.2], 0.8)).toEqual({
      parts: ["-0.40", "1.20"],
      total: "0.80",
    });
    expect(roundedSum([-0.001, 0.5], 0.499)).toEqual({
      parts: ["0.00", "0.50"],
      total: "0.50",
    });
    for (const [a, b] of [
      [0.125, 0.125],
      [1.115, -2.335],
      [3.333, 3.333],
    ]) {
      const { parts, total } = roundedSum([a, b], a + b);
      expect(Number(parts[0]) + Number(parts[1])).toBeCloseTo(Number(total), 9);
      expect(Math.abs(Number(parts[0]) - a)).toBeLessThanOrEqual(0.0100001);
      expect(Math.abs(Number(parts[1]) - b)).toBeLessThanOrEqual(0.0100001);
    }
  });

  it("puts z-scores, rules and shares in plain words", () => {
    expect(ruleWords(["stream_start", "silent_audio"])).toBe(
      "near the stream’s start and the audio was silent",
    );
    expect(ruleWords(["new_rule"])).toBe("new rule");
    expect(factorWords(0.5)).toBe("half");
    expect(factorWords(0.25)).toBe("a quarter");
    expect(factorWords(0.3)).toBe("30%");
    expect(fixed(-0.001)).toBe("0.00");
    expect(fixed(-1.5, 1)).toBe("-1.5");
    expect(dbOf(0.1)).toBeCloseTo(-20, 9);
    expect(dbOf(0)).toBeNull();
    expect(dbOf(null)).toBeNull();
  });
});

describe("skippedPeaks", () => {
  it("names the peak dropped for spacing and the clip that beat it", () => {
    const e = explain({ ...RESULT, window_scores: traced() });
    expect(skippedPeaks(e)).toEqual([
      {
        index: 16,
        startS: 160,
        score: WS.scores[16],
        base: WS.scores[16],
        reason: { kind: "spacing", byRank: 2, byStartS: 150 },
      },
    ]);
  });

  it("names a kept peak a rule pushed below the last clip", () => {
    const trace = traced();
    const e = explain({
      ...RESULT,
      candidates: RESULT.candidates.filter((c) => c.rank <= 2),
      window_scores: {
        ...trace,
        base_scores: trace.base_scores!.map((b, i) => (i === 22 ? 4 : b)),
        rule_adjustments: [
          ...trace.rule_adjustments!,
          { window_index: 22, flags: ["silent_audio"], factor: 0.5 },
        ],
      },
    });
    const skipped = skippedPeaks(e);
    expect(skipped[0]).toMatchObject({
      index: 22,
      base: 4,
      reason: { kind: "rule", flags: ["silent_audio"] },
    });
    // Window 16 scored under clip 2, the last pick here, so it isn't listed.
    expect(skipped.map((s) => s.index)).toEqual([22]);
  });

  it("is empty on older results", () => {
    expect(skippedPeaks(explain({ ...RESULT, window_scores: null }))).toEqual(
      [],
    );
  });
});

describe("scoreLadder", () => {
  it("orders the picks by rank with their ranking scores", () => {
    const e = explain(RESULT);
    expect(scoreLadder([...e.picks].reverse()).map((l) => l.rank)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(scoreLadder(e.picks)[0].score).toBe(RESULT.candidates[0].score);
  });
});

describe("louderWords", () => {
  it("says the voice against usual in dB, never as a negative level", () => {
    // 0.251 is −12 dB, 0.097 is −20 dB: 8 dB louder.
    expect(louderWords(0.251, 0.097)).toBe("8 dB louder than usual");
    expect(louderWords(0.097, 0.251)).toBe("8 dB quieter than usual");
    expect(louderWords(0.1, 0.1)).toBe("as loud as usual");
    expect(louderWords(0.104, 0.1)).toBe("as loud as usual");
    expect(louderWords(null, 0.1)).toBe("silent");
    expect(louderWords(0, 0.1)).toBe("silent");
    for (const [a, b] of [
      [0.3, 0.01],
      [0.01, 0.3],
      [0.5, 0.49],
    ]) {
      expect(louderWords(a, b)).not.toMatch(/-|−/);
    }
  });
});

describe("scorePoints", () => {
  const math = (chatZ: number | null, voiceZ: number | null, base: number) => ({
    ...pieceMath(traced(), 7, 256)!,
    chat: { value: 1, z: chatZ, mean: 1, std: 1 },
    loudness: { value: 0.1, z: voiceZ, mean: 0.1, std: 0.1 },
    base,
  });

  it("gives each signal its points, joined end to end to the score", () => {
    const p = scorePoints(math(0.734, 5.356, 6.09), "chat_and_voice");
    expect(p.parts.map((x) => [x.kind, x.shown])).toEqual([
      ["chat", "+0.73"],
      ["voice", "+5.36"],
    ]);
    expect(p.shownTotal).toBe("6.09");
    // The voice segment starts where chat's ends, and the last one ends at the total.
    expect(p.parts[0]).toMatchObject({ from: 0, to: 0.734 });
    expect(p.parts[1].from).toBe(p.parts[0].to);
    expect(p.parts[1].to).toBeCloseTo(6.09, 9);
    expect([p.lo, p.hi]).toEqual([0, p.parts[1].to]);
  });

  it("makes the shown points add up to the shown total", () => {
    for (const [c, v] of [
      [1.004, 2.003],
      [0.125, 0.125],
      [3.335, -1.115],
      [-0.42, -0.31],
    ]) {
      const p = scorePoints(math(c, v, c + v), "chat_and_voice");
      const num = (t: string) => Number(t.replace("−", "-"));
      expect(num(p.parts[0].shown) + num(p.parts[1].shown)).toBeCloseTo(
        num(p.shownTotal),
        9,
      );
    }
  });

  it("goes left of usual for readings below it, and keeps 0 on the scale", () => {
    const p = scorePoints(math(-0.4, 1.2, 0.8), "chat_and_voice");
    expect(p.parts[0].shown).toBe("−0.40");
    expect(p.lo).toBe(-0.4);
    expect(p.hi).toBeCloseTo(1.2, 9);
    const up = scorePoints(math(2, 1, 3), "chat_and_voice");
    expect(up.lo).toBe(0);
  });

  it("counts only what the scorer added, and a missing reading as 0", () => {
    expect(
      scorePoints(math(2, 1, 1), "voice").parts.map((x) => x.kind),
    ).toEqual(["voice"]);
    expect(scorePoints(math(2, 1, 2), "chat").parts.map((x) => x.kind)).toEqual(
      ["chat"],
    );
    const missing = scorePoints(math(null, 1.5, 1.5), "chat_and_voice");
    expect(missing.parts[0]).toMatchObject({ points: 0, shown: "0.00" });
  });
});
