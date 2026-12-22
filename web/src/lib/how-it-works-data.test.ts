import { describe, expect, it } from "vitest";

import {
  APP_MODEL,
  MODEL_ROWS,
  modelFacts,
  STRONGEST_SIGNALS,
  wholePercent,
} from "./how-it-works-data";

describe("how-it-works data constants", () => {
  it("rounds fractions to whole percents across boundaries", () => {
    expect(wholePercent(0)).toBe(0);
    expect(wholePercent(0.004)).toBe(0);
    expect(wholePercent(0.005)).toBe(1);
    expect(wholePercent(0.8867)).toBe(89);
    expect(wholePercent(0.999)).toBe(100);
    expect(wholePercent(1.5)).toBe(150);
    expect(wholePercent(-0.1)).toBe(-10);
    expect(Number.isNaN(wholePercent(Number.NaN))).toBe(true);
  });

  it("keeps the model rows well formed with one app model and one fallback", () => {
    const keys = MODEL_ROWS.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const row of MODEL_ROWS) {
      expect(row.name.length).toBeGreaterThan(0);
      for (const estimate of [row.topClips, row.quietChat]) {
        expect(estimate.ciLow).toBeLessThanOrEqual(estimate.mean);
        expect(estimate.mean).toBeLessThanOrEqual(estimate.ciHigh);
        expect(estimate.mean).toBeGreaterThanOrEqual(0);
        expect(estimate.mean).toBeLessThanOrEqual(1);
      }
    }
    expect(MODEL_ROWS.filter((row) => row.role === "app")).toHaveLength(1);
    expect(MODEL_ROWS.filter((row) => row.role === "fallback")).toHaveLength(1);
    expect(STRONGEST_SIGNALS).toHaveLength(5);
  });

  it("describes the model that ranked a result, not only today's", () => {
    expect(modelFacts("view_ranker")).toEqual(APP_MODEL);
    expect(modelFacts("lightgbm_5seed")).toMatchObject({
      signals: 39,
      trees: 200,
      scoreIsShare: false,
    });
  });
});
