import { describe, expect, it } from "vitest";

import {
  MODEL_ROWS,
  MODEL_RUNS,
  MODEL_SIGNALS,
  MODEL_TREES,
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
      expect(["exp-007", "exp-008"]).toContain(row.source);
      for (const estimate of [row.hitRate, row.topClips]) {
        expect(estimate.ciLow).toBeLessThanOrEqual(estimate.mean);
        expect(estimate.mean).toBeLessThanOrEqual(estimate.ciHigh);
        expect(estimate.mean).toBeGreaterThanOrEqual(0);
        expect(estimate.mean).toBeLessThanOrEqual(1);
      }
    }
    expect(MODEL_ROWS.filter((row) => row.role === "app")).toHaveLength(1);
    expect(MODEL_ROWS.filter((row) => row.role === "fallback")).toHaveLength(1);
    expect(MODEL_ROWS.find((row) => row.role === "app")?.key).toBe(
      "lightgbm_5seed",
    );
    expect(MODEL_SIGNALS).toBeGreaterThan(0);
    expect(MODEL_RUNS).toBeGreaterThan(0);
    expect(MODEL_TREES).toBeGreaterThan(0);
    expect(STRONGEST_SIGNALS).toHaveLength(5);
  });
});
