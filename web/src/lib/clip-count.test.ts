import { describe, expect, it } from "vitest";

import {
  MAX_CLIP_COUNT,
  MIN_CLIP_COUNT,
  autoClipCount,
  clampClipCount,
  effectiveClipCount,
  resolveClipCount,
} from "@/lib/clip-count";

describe("autoClipCount", () => {
  it("scales with the analyzed length and clamps to 5-20", () => {
    expect(autoClipCount(15 * 60)).toBe(5);
    expect(autoClipCount(20 * 60)).toBe(5);
    expect(autoClipCount(60 * 60)).toBe(8);
    expect(autoClipCount(3 * 60 * 60)).toBe(12);
    expect(autoClipCount(6 * 60 * 60)).toBe(17);
    expect(autoClipCount(10 * 60 * 60)).toBe(20);
    expect(autoClipCount(24 * 60 * 60)).toBe(20);
  });

  it("falls back to the minimum for an unknown length", () => {
    expect(autoClipCount(0)).toBe(5);
    expect(autoClipCount(Number.NaN)).toBe(5);
  });
});

describe("resolveClipCount and effectiveClipCount", () => {
  it("uses an explicit count or the automatic one", () => {
    expect(MIN_CLIP_COUNT).toBe(1);
    expect(MAX_CLIP_COUNT).toBe(20);
    expect(resolveClipCount(null, 3600)).toBe(8);
    expect(resolveClipCount(15, 3600)).toBe(15);
    expect(clampClipCount(0)).toBe(1);
    expect(clampClipCount(21)).toBe(20);
    expect(clampClipCount(2.4)).toBe(2);
  });

  it("prefers the job's latest choice, then the result's resolved count, then 10", () => {
    expect(effectiveClipCount({ clip_count: 12 }, { clip_count: null })).toBe(
      12,
    );
    expect(effectiveClipCount({ clip_count: 12 }, { clip_count: 7 })).toBe(7);
    expect(effectiveClipCount({ clip_count: 12 }, undefined)).toBe(12);
    expect(effectiveClipCount({}, { clip_count: null })).toBe(10);
    expect(effectiveClipCount({}, undefined)).toBe(10);
  });
});
