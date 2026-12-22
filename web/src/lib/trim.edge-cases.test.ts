import { describe, expect, it } from "vitest";

import {
  clampTrim,
  nudgeEnd,
  nudgeStart,
  trimError,
  unavailableReasonLabel,
  type TrimBounds,
} from "./trim";

const BOUNDS: TrimBounds = { minStartS: 80, maxEndS: 200, maxDurationS: 90 };
const WIDE: TrimBounds = { minStartS: 0, maxEndS: 360, maxDurationS: null };

describe("trim helpers with hostile numbers", () => {
  it("falls back to the bounds for non-finite start and end", () => {
    expect(clampTrim(Number.NaN, Number.NaN, BOUNDS)).toEqual({
      startS: 80,
      endS: 170,
    });
    expect(clampTrim(Infinity, -Infinity, BOUNDS)).toEqual({
      startS: 80,
      endS: 170,
    });
    expect(clampTrim(120, Number.POSITIVE_INFINITY, WIDE)).toEqual({
      startS: 120,
      endS: 360,
    });
  });

  it("treats a non-finite nudge delta as no movement", () => {
    expect(nudgeStart({ startS: 118, endS: 148 }, Number.NaN, WIDE)).toEqual({
      startS: 118,
      endS: 148,
    });
    expect(nudgeEnd({ startS: 118, endS: 148 }, Number.NaN, WIDE)).toEqual({
      startS: 118,
      endS: 148,
    });
    expect(nudgeStart({ startS: 118, endS: 148 }, Number.NaN, BOUNDS)).toEqual({
      startS: 118,
      endS: 148,
    });
    expect(nudgeEnd({ startS: 118, endS: 148 }, Number.NaN, BOUNDS)).toEqual({
      startS: 118,
      endS: 148,
    });
  });

  it("clamps infinite nudges to the limits", () => {
    expect(nudgeStart({ startS: 118, endS: 148 }, Infinity, WIDE)).toEqual({
      startS: 147.5,
      endS: 148,
    });
    expect(nudgeStart({ startS: 118, endS: 148 }, -Infinity, WIDE)).toEqual({
      startS: 0,
      endS: 148,
    });
    expect(nudgeEnd({ startS: 118, endS: 148 }, Infinity, WIDE)).toEqual({
      startS: 118,
      endS: 360,
    });
    expect(nudgeEnd({ startS: 118, endS: 148 }, -Infinity, WIDE)).toEqual({
      startS: 118,
      endS: 118.5,
    });
  });

  it("keeps float-noise edges valid after clamping and nudging", () => {
    const bounds = { minStartS: 0, maxEndS: 360, maxDurationS: 90 };
    for (const start of [0, 38.3, 120.04, 359.96]) {
      const clamped = clampTrim(start, 360, bounds, "start");
      expect(trimError(clamped, bounds)).toBeNull();
      expect(clamped.endS - clamped.startS).toBeLessThanOrEqual(90 + 1e-9);
    }
  });
});

describe("trimError messages and boundaries", () => {
  it("accepts the exact minimum and maximum durations", () => {
    expect(trimError({ startS: 100, endS: 100.5 }, WIDE)).toBeNull();
    expect(trimError({ startS: 100, endS: 190 }, BOUNDS)).toBeNull();
    expect(trimError({ startS: 100, endS: 190.01 }, BOUNDS)).toMatch(
      /at most 90 seconds/,
    );
    expect(trimError({ startS: 100, endS: 100.49 }, WIDE)).toMatch(
      /at least 0.5 seconds/,
    );
  });

  it("rejects non-finite and reversed intervals", () => {
    expect(trimError({ startS: Number.NaN, endS: 10 }, WIDE)).toBe(
      "Enter valid start and end times.",
    );
    expect(trimError({ startS: 10, endS: Infinity }, WIDE)).toBe(
      "Enter valid start and end times.",
    );
    expect(trimError({ startS: 10, endS: 10 }, WIDE)).toBe(
      "End time must be after start time.",
    );
    expect(trimError({ startS: 20, endS: 10 }, WIDE)).toBe(
      "End time must be after start time.",
    );
    expect(trimError({ startS: -1, endS: 10 }, WIDE)).toMatch(
      /between 0\.0s and 360\.0s/,
    );
    expect(trimError({ startS: 0, endS: 361 }, WIDE)).toMatch(
      /between 0\.0s and 360\.0s/,
    );
  });

  it("labels open-enum media reasons with a default", () => {
    expect(unavailableReasonLabel("source_unavailable")).toBe(
      "Source unavailable",
    );
    expect(unavailableReasonLabel("local_file_missing")).toBe(
      "Local file missing",
    );
    expect(unavailableReasonLabel("fetch_failed")).toBe("Download failed");
    expect(unavailableReasonLabel("some_new_reason")).toBe("Video unavailable");
    expect(unavailableReasonLabel(null)).toBe("Video unavailable");
  });
});
