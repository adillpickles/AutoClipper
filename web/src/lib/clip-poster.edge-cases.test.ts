import { describe, expect, it } from "vitest";

import {
  createLimiter,
  darkShare,
  pickPoster,
  posterTime,
  posterTries,
} from "./clip-poster";

describe("poster helpers with hostile inputs", () => {
  it("picks zero for zero, negative and non-finite durations", () => {
    for (const duration of [0, -1, Number.NaN, Infinity, -Infinity]) {
      expect(posterTime(duration)).toBe(0);
    }
    expect(posterTime(0.01)).toBeCloseTo(0.003);
    expect(posterTime(4)).toBeCloseTo(1.2);
    expect(posterTime(5)).toBe(1.5);
    expect(posterTime(3600)).toBe(1.5);
  });

  it("keeps poster tries inside the clip and handles bad first times", () => {
    for (const duration of [0, -1, Number.NaN, Infinity, -Infinity]) {
      expect(posterTries(duration, 1.5)).toEqual([0]);
    }
    expect(posterTries(60, Number.NaN)).toEqual(posterTries(60, 0));
    expect(posterTries(60, Number.POSITIVE_INFINITY)).toEqual(
      posterTries(60, 0),
    );
    expect(posterTries(60, -5)).toEqual(posterTries(60, 0));
    expect(posterTries(60, 1000)[0]).toBeCloseTo(59.9);
    for (const tries of [
      posterTries(45, 1.5),
      posterTries(10, 1.5),
      posterTries(0.05, 1),
      posterTries(60, 55),
    ]) {
      expect(tries.length).toBeGreaterThanOrEqual(1);
      for (const t of tries) {
        expect(Number.isFinite(t)).toBe(true);
        expect(t).toBeGreaterThanOrEqual(0);
      }
    }
    expect(posterTries(45, 1.5)).toEqual([1.5, 3, 4.5, 6, 8, 10, 12]);
    expect(posterTries(10, 1.5)).toEqual([1.5, 3, 4.5]);
  });

  it("measures dark shares for empty, tiny and non-RGBA-length buffers", () => {
    expect(darkShare([])).toBe(0);
    expect(darkShare([0, 0])).toBe(0);
    expect(darkShare([0, 0, 0])).toBe(1);
    expect(darkShare([31, 31, 31])).toBe(1);
    expect(darkShare([33, 33, 33])).toBe(0);
    expect(darkShare([255, 255, 255, 255, 0, 0, 0, 255])).toBe(0);
    expect(
      darkShare(
        new Uint8ClampedArray([
          0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
          255, 255, 255, 255, 255,
        ]),
      ),
    ).toBe(0.5);
  });

  it("picks the first light frame, else the least dark, and null with no tries", () => {
    expect(pickPoster([], 0)).toBeNull();
    expect(pickPoster([], 2)).toBeNull();
    expect(pickPoster([0.9], 2)).toBeNull();
    expect(pickPoster([0.5], 1)).toBe(0);
    expect(pickPoster([0.51], 1)).toBe(0);
    expect(pickPoster([0.51, 0.5], 2)).toBe(1);
    expect(pickPoster([0.7, 0.68, 0.68], 3)).toBe(1);
    expect(pickPoster([0.68, 0.68], 2)).toBe(0);
    expect(pickPoster([Number.NaN, 0.9], 2)).toBe(0);
  });

  it("runs limited tasks in order and continues after a rejection", async () => {
    const run = createLimiter(1);
    const order: string[] = [];
    const first = run(async () => {
      order.push("a");
      await Promise.resolve();
      return 1;
    });
    const second = run(async () => {
      order.push("b");
      throw new Error("boom");
    });
    const third = run(async () => {
      order.push("c");
      return 3;
    });
    await expect(first).resolves.toBe(1);
    await expect(second).rejects.toThrow("boom");
    await expect(third).resolves.toBe(3);
    expect(order).toEqual(["a", "b", "c"]);
  });
});
