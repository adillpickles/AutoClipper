import { describe, expect, it } from "vitest";

import { chatPaths, VIEW_H, VIEW_W, waveformPath } from "./lanes";

function points(path: string): [number, number][] {
  return [...path.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((match) => [
    Number(match[1]),
    Number(match[2]),
  ]);
}

describe("waveformPath", () => {
  it("is a closed envelope mirrored around the lane's middle", () => {
    const path = waveformPath([0, 1, 0.5, 0.25], 1, 4);
    expect(path).not.toBeNull();
    expect(path!.endsWith("Z")).toBe(true);
    const vertices = points(path!);
    // Two flat ends plus one point per step, then the same back along the bottom.
    expect(vertices).toHaveLength(12);
    const top = vertices.slice(0, 6);
    const bottom = vertices.slice(6).reverse();
    top.forEach(([x, y], i) => {
      expect(bottom[i][0]).toBe(x);
      expect(bottom[i][1] + y).toBeCloseTo(VIEW_H);
    });
    expect(top[0][0]).toBe(0);
    expect(top[top.length - 1][0]).toBe(VIEW_W);
    // The loudest point reaches near the top; silence keeps a hairline.
    expect(top[2][1]).toBeLessThan(10);
    expect(VIEW_H / 2 - top[1][1]).toBeGreaterThan(0);
    expect(VIEW_H / 2 - top[1][1]).toBeLessThan(1);
  });

  it("places each point at the middle of its step and drops points past the span", () => {
    const path = waveformPath([0.5, 0.5, 0.5], 1, 2)!;
    const xs = points(path)
      .slice(0, 4)
      .map(([x]) => x);
    expect(xs).toEqual([0, 250, 750, 1000]);
  });

  it("clamps peaks outside 0–1", () => {
    const path = waveformPath([2, -1], 1, 2)!;
    const top = points(path).slice(0, 4);
    expect(Math.min(...top.map(([, y]) => y))).toBeGreaterThanOrEqual(0);
  });

  it("is null without audio", () => {
    expect(waveformPath(null, 0.1, 10)).toBeNull();
    expect(waveformPath([], 0.1, 10)).toBeNull();
    expect(waveformPath([0.5], 0, 10)).toBeNull();
  });
});

describe("chatPaths", () => {
  it("draws one area per run of measured points, with gaps at null", () => {
    const paths = chatPaths([1, 2, null, null, 3, 4], 1, 6);
    expect(paths).toHaveLength(2);
    for (const path of paths) expect(path.endsWith("Z")).toBe(true);
  });

  it("scales the busiest stretch near the top", () => {
    const [path] = chatPaths([0, 0, 10], 1, 3);
    const ys = points(path).map(([, y]) => y);
    expect(Math.min(...ys)).toBeLessThan(20);
    expect(Math.max(...ys)).toBe(VIEW_H);
  });

  it("is empty without chat or without any measured point", () => {
    expect(chatPaths(null, 1, 10)).toEqual([]);
    expect(chatPaths([null, null], 1, 2)).toEqual([]);
  });
});
