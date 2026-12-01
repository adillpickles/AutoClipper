import { describe, expect, it } from "vitest";

import {
  CURVE_FLOOR,
  LOUDNESS_TOP,
  activitySummary,
  curvePaths,
  drawableActivity,
  inStretch,
  missingStretches,
  normalizeSeries,
  quantile,
  seriesRuns,
  usableSeries,
} from "./activity";

describe("usableSeries", () => {
  it("keeps numbers and nulls, and drops series with nothing measured", () => {
    expect(usableSeries([1, null, 2])).toEqual([1, null, 2]);
    expect(usableSeries([1, Number.NaN, "x"])).toEqual([1, null, null]);
    expect(usableSeries([null, null])).toBeNull();
    expect(usableSeries(null)).toBeNull();
    expect(usableSeries(undefined)).toBeNull();
  });
});

describe("quantile", () => {
  it("interpolates between neighbours", () => {
    expect(quantile([0, 10], 0.5)).toBe(5);
    expect(quantile([1, 2, 3], 1)).toBe(3);
    expect(quantile([], 0.5)).toBeNaN();
  });
});

describe("normalizeSeries", () => {
  it("scales chat from zero to its 98th percentile, so one spike doesn't flatten the rest", () => {
    const rates = [...Array.from({ length: 100 }, (_, i) => i), 1000];
    const heights = normalizeSeries(rates, "chat");
    expect(heights[49]).toBeCloseTo(0.5);
    expect(heights[100]).toBe(1); // the spike is clamped
    expect(normalizeSeries([0, 2, null, 4], "chat")[2]).toBeNull();
  });

  it("falls back to the maximum when a chat is silent except for one burst", () => {
    const heights = normalizeSeries([...Array(60).fill(0), 5], "chat");
    expect(heights[0]).toBe(0);
    expect(heights[60]).toBe(1);
  });

  it("keeps digital silence at the baseline and out of the loudness scale", () => {
    const audible = Array.from({ length: 81 }, (_, i) => -35 + i * 0.25);
    const heights = normalizeSeries(
      [...Array(20).fill(-60), ...audible],
      "loudness",
    );
    expect(heights.slice(0, 20).every((h) => h === 0)).toBe(true);
    // -25 dBFS sits mid-track instead of squashed near the top by the silence.
    expect(heights[20 + 40]).toBeGreaterThan(0.4);
    expect(heights[20 + 40]).toBeLessThan(0.6);
    expect(heights[20]).toBe(0);
    expect(heights[20 + 80]).toBe(1);
  });

  it("draws a flat series without dividing by zero", () => {
    expect(normalizeSeries([0, 0], "chat")).toEqual([0, 0]);
    expect(normalizeSeries([-20, -20], "loudness")).toEqual([0.5, 0.5]);
    expect(normalizeSeries([-60, -60], "loudness")).toEqual([0.5, 0.5]);
    // Silence stays on the baseline when every audible point has the same level.
    expect(normalizeSeries([-60, -20, -20], "loudness")).toEqual([0, 0.5, 0.5]);
  });
});

describe("seriesRuns", () => {
  it("splits at nulls", () => {
    expect(seriesRuns([null, 1, 2, null, null, 3])).toEqual([
      [1, 2],
      [5, 5],
    ]);
    expect(seriesRuns([null])).toEqual([]);
  });
});

describe("curvePaths", () => {
  it("draws one sub-path per measured run, leaving gaps", () => {
    const paths = curvePaths([1, 1, null, 0], 10, 40, { area: false });
    expect(paths).toHaveLength(2);
    // First run spans 0–20 s (0–500 in the viewBox), points at the step centres.
    expect(paths[0]).toBe("M0 24 L125 24 L375 24 L500 24");
    // The lone last point is a flat plateau across its own step, on the baseline.
    expect(paths[1]).toBe("M750 97 L875 97 L1000 97");
  });

  it("caps a curve at a lower top, anchored at the bottom", () => {
    const [line] = curvePaths([1, 0], 10, 20, {
      area: false,
      top: LOUDNESS_TOP,
    });
    expect(LOUDNESS_TOP).toBe(40); // 60% of the track's height
    expect(line).toBe("M0 40 L250 40 L750 97 L1000 97");
  });

  it("closes an area down to the bottom edge", () => {
    const [area] = curvePaths([0.5], 10, 10, { area: true });
    expect(area).toBe("M0 60.5 L500 60.5 L1000 60.5 L1000 100 L0 100 Z");
  });

  it("draws a measured quiet stretch on a visible baseline, not on the edge (#304)", () => {
    expect(CURVE_FLOOR).toBeGreaterThan(0);
    const [quiet] = curvePaths([0, 0], 10, 20, { area: true });
    // A thin band from the baseline down to the bottom edge: it has height, so it shows.
    expect(quiet).toBe("M0 97 L250 97 L750 97 L1000 97 L1000 100 L0 100 Z");
    // A curve can still sit on the edge when asked to.
    expect(curvePaths([0], 10, 10, { area: false, floor: 0 })[0]).toBe(
      "M0 100 L500 100 L1000 100",
    );
  });

  it("cuts the last step at the VOD's end and drops points past it", () => {
    const [line] = curvePaths([1, 1, 1], 10, 15, { area: false });
    expect(line).toBe("M0 24 L333.33 24 L833.33 24 L1000 24");
  });

  it("draws nothing for an all-null series or a bad step", () => {
    expect(curvePaths([null, null], 10, 20, { area: true })).toEqual([]);
    expect(curvePaths([1], 0, 20, { area: true })).toEqual([]);
  });
});

describe("drawableActivity and activitySummary", () => {
  it("is empty and silent without activity", () => {
    expect(drawableActivity(undefined)).toEqual({});
    expect(drawableActivity(null)).toEqual({});
    expect(activitySummary(undefined, 60)).toBeNull();
    expect(
      activitySummary({ step_s: 10, chat: null, loudness: null }, 60),
    ).toBeNull();
  });

  it("summarizes peaks, a missing family and gaps", () => {
    const text = activitySummary(
      { step_s: 10, chat: null, loudness: [-30, null, -10, -25] },
      40,
    );
    expect(text).toBe(
      "Activity behind the timeline: the stream is loudest around 0:25. No chat was measured. Some stretches have no loudness measurement.",
    );
  });

  it("ignores a last null point in the tail too short for a window", () => {
    const activity = { step_s: 10, chat: [1, 2, 1, null], loudness: null };
    // 34 s: the last point starts at 30 s, within half a window of the end.
    expect(drawableActivity(activity, 34).chat).toEqual([1, 2, 1]);
    expect(activitySummary(activity, 34)).not.toContain("no data");
    // 40 s: a window fits there, so the null point is a real gap.
    expect(drawableActivity(activity, 40).chat).toEqual([1, 2, 1, null]);
    expect(activitySummary(activity, 40)).toContain(
      "Chat has no data for 0:10 in one stretch: missing, not quiet.",
    );
    // 35 s: exactly half a window is left, so a window starts at 30 s and the gap is real.
    expect(drawableActivity(activity, 35).chat).toEqual([1, 2, 1, null]);
  });

  it("names chat's peak rate", () => {
    expect(
      activitySummary({ step_s: 10, chat: [1, 8.06, 2], loudness: null }, 30),
    ).toContain("chat is busiest around 0:15, at 8.1 messages a second");
  });
});

describe("missingStretches", () => {
  it("finds each run of unmeasured points, in seconds, and cuts the last at the VOD's end", () => {
    expect(missingStretches([null, 1, null, null, 0, null], 10, 55)).toEqual([
      { startS: 0, endS: 10 },
      { startS: 20, endS: 40 },
      { startS: 50, endS: 55 },
    ]);
  });

  it("treats a measured zero as quiet, not missing", () => {
    expect(missingStretches([0, 0, 0], 10, 30)).toEqual([]);
  });

  it("is empty without a series, a step, or any measured point", () => {
    expect(missingStretches(null, 10, 30)).toEqual([]);
    expect(missingStretches([1, null], 0, 30)).toEqual([]);
    expect(missingStretches([null, null], 10, 20)).toEqual([]);
  });

  it("says whether a time falls in a stretch (start included, end not)", () => {
    const stretches = [{ startS: 20, endS: 40 }];
    expect(inStretch(20, stretches)).toBe(true);
    expect(inStretch(39.9, stretches)).toBe(true);
    expect(inStretch(40, stretches)).toBe(false);
    expect(inStretch(5, stretches)).toBe(false);
  });

  it("is summarized with how much chat is missing", () => {
    expect(
      activitySummary(
        { step_s: 60, chat: [1, null, null, 2, null, 3], loudness: null },
        360,
      ),
    ).toContain(
      "Chat has no data for 3:00 in 2 stretches: missing, not quiet.",
    );
  });
});
