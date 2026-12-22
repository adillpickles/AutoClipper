import { describe, expect, it } from "vitest";

import { MIN_RECT_SIZE, type Rect } from "@/lib/api/types";
import {
  clampRect,
  conformRect,
  defaultMainCrop,
  facecamBoxShape,
  facecamPaneAspect,
  fitAspectInside,
  fitToWidthFraction,
  framingFace,
  initialFacecam,
  keyboardChange,
  mainPaneAspect,
  minimumSize,
  moveRect,
  paneVideoPlacement,
  pixelAspect,
  rectPlacement,
  resizeRect,
  sameRect,
  scaleRect,
  screenshareTopFraction,
  sourceAspect,
  stackedGameplayCrop,
  toRatio,
  toRequestRect,
  withRatio,
  type BoxShape,
} from "./crop";
import type { SetupLayout } from "@/lib/profiles";

const SOURCE = { width: 1920, height: 1080 };

function expectValid(rect: Rect) {
  for (const value of [rect.x, rect.y, rect.w, rect.h]) {
    expect(Number.isFinite(value)).toBe(true);
  }
  expect(rect.x).toBeGreaterThanOrEqual(0);
  expect(rect.y).toBeGreaterThanOrEqual(0);
  expect(rect.w).toBeGreaterThanOrEqual(MIN_RECT_SIZE - 1e-9);
  expect(rect.h).toBeGreaterThanOrEqual(MIN_RECT_SIZE - 1e-9);
  expect(rect.x + rect.w).toBeLessThanOrEqual(1 + 1e-9);
  expect(rect.y + rect.h).toBeLessThanOrEqual(1 + 1e-9);
}

const LOCKED: BoxShape = { kind: "locked", ratio: 0.3 };
const FREE: BoxShape = { kind: "free", minRatio: 0.1, maxRatio: 0.8 };

describe("crop geometry with hostile inputs", () => {
  it("falls back to 16:9 for missing, zero or non-finite source sizes", () => {
    for (const source of [
      null,
      { width: 0, height: 1080 },
      { width: 1920, height: -1 },
      { width: Number.NaN, height: 1080 },
    ]) {
      expect(sourceAspect(source)).toBeCloseTo(16 / 9);
    }
    expect(sourceAspect({ width: 1440, height: 1080 })).toBeCloseTo(4 / 3);
    expect(toRatio(9 / 16, SOURCE)).toBeCloseTo(9 / 16 / (16 / 9));
    expect(
      pixelAspect({ x: 0, y: 0, w: 0.31640625, h: 1 }, SOURCE),
    ).toBeCloseTo(9 / 16);
  });

  it("clamps rects with NaN or Infinity into a valid box", () => {
    const hostile = [
      { x: Number.NaN, y: Number.NaN, w: Number.NaN, h: Number.NaN },
      { x: Infinity, y: -Infinity, w: Infinity, h: -Infinity },
      { x: -5, y: 2, w: 0.001, h: 4 },
      { x: 0.99, y: 0.99, w: 0.5, h: 0.5 },
    ];
    for (const rect of hostile) {
      expectValid(clampRect(rect));
      expectValid(moveRect(rect, Number.NaN, Number.NaN));
      expectValid(moveRect(rect, 5, -5));
    }
  });

  it("keeps fitAspectInside inside the frame and ignores bad ratios", () => {
    const frame = { x: 0, y: 0, w: 1, h: 1 };
    const fitted = fitAspectInside(frame, 9 / 16 / (16 / 9));
    expectValid(fitted);
    expect(fitted.w / fitted.h).toBeCloseTo(9 / 16 / (16 / 9));
    expect(fitAspectInside(frame, 0)).toEqual(frame);
    expect(fitAspectInside(frame, Number.NaN)).toEqual(frame);
    expect(fitAspectInside(frame, -1)).toEqual(frame);
    const withBadFocus = fitAspectInside(frame, 0.3, {
      x: Number.NaN,
      y: Number.NaN,
      w: 0.1,
      h: 0.1,
    });
    expectValid(withBadFocus);
  });

  it("rejects invalid framing faces and accepts a finite one with area", () => {
    expect(framingFace(null)).toBeNull();
    expect(framingFace(undefined)).toBeNull();
    expect(
      framingFace({
        face: { x: 0.1, y: 0.1, w: 0, h: 0.2 },
      }),
    ).toBeNull();
    expect(
      framingFace({
        face: { x: Number.NaN, y: 0.1, w: 0.2, h: 0.2 },
      }),
    ).toBeNull();
    const face = { x: 0.1, y: 0.1, w: 0.2, h: 0.2 };
    expect(framingFace({ face })).toEqual(face);
  });

  it("keeps withRatio, conformRect, resizeRect and scaleRect valid", () => {
    const start = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
    expectValid(withRatio(start, 0.3));
    expectValid(withRatio(start, 0));
    expectValid(withRatio(start, -1));
    expectValid(withRatio(start, Number.NaN));
    expectValid(conformRect(start, LOCKED));
    expectValid(conformRect(start, FREE));

    for (const corner of ["nw", "ne", "sw", "se"] as const) {
      expectValid(resizeRect(start, corner, { x: -5, y: 5 }, LOCKED));
      expectValid(resizeRect(start, corner, { x: 5, y: -5 }, FREE));
      expectValid(
        resizeRect(start, corner, { x: Number.NaN, y: Number.NaN }, LOCKED),
      );
      expectValid(
        resizeRect(start, corner, { x: Number.NaN, y: Number.NaN }, FREE),
      );
    }
    for (const factor of [0, -1, Number.NaN, Infinity, 100]) {
      expectValid(scaleRect(start, factor, LOCKED));
      expectValid(scaleRect(start, factor, FREE));
    }
  });

  it("handles keyboard changes and boundary nudges", () => {
    const rect = { x: 0, y: 0, w: 0.2, h: 0.2 };
    expect(keyboardChange(rect, "Enter", false, LOCKED)).toBeNull();
    expect(keyboardChange(rect, "ArrowLeft", false, LOCKED)).toEqual(rect);
    expect(keyboardChange(rect, "ArrowRight", true, LOCKED)).toEqual({
      ...rect,
      x: 0.05,
    });
    expectValid(keyboardChange(rect, "-", false, LOCKED)!);
    expectValid(keyboardChange(rect, "=", false, FREE)!);
  });
});

describe("panes, placement and server rounding", () => {
  it("clamps bad facecam fractions instead of producing NaN panes", () => {
    for (const layout of [
      "center_crop",
      "stacked",
      "screenshare",
      "fit",
    ] as SetupLayout[]) {
      for (const fraction of [Number.NaN, Infinity, -Infinity, 0, 1]) {
        const main = mainPaneAspect(layout, SOURCE, fraction);
        const face = facecamPaneAspect(layout, SOURCE, fraction);
        if (main !== null) expect(Number.isFinite(main)).toBe(true);
        if (face !== null) expect(Number.isFinite(face)).toBe(true);
      }
    }
    expect(mainPaneAspect("fit", SOURCE, 0.35)).toBeNull();
    expect(facecamPaneAspect("center_crop", SOURCE, 0.35)).toBeNull();
    expect(fitToWidthFraction(null)).toBeCloseTo(607.5 / 1920);
    expect(screenshareTopFraction({ width: 1080, height: 1920 })).toBeCloseTo(
      0.65,
    );
  });

  it("starts main and facecam boxes inside the frame even with bad inputs", () => {
    for (const layout of [
      "center_crop",
      "stacked",
      "screenshare",
      "fit",
    ] as SetupLayout[]) {
      const main = defaultMainCrop(layout, SOURCE, 0.35, {
        x: Number.NaN,
        y: 0.6,
        w: 0.3,
        h: 0.4,
      });
      if (main !== null) expectValid(main);
    }
    for (const facecam of [
      null,
      undefined,
      { x: 0.9, y: 0.9, w: 0.01, h: 0.01 },
      { x: Number.NaN, y: 0, w: Number.NaN, h: 0 },
      { x: -1, y: 2, w: 5, h: 5 },
    ]) {
      expectValid(initialFacecam(facecam, SOURCE));
      const crop = stackedGameplayCrop(SOURCE, 0.35, facecam ?? null);
      expectValid(crop);
    }
    expectValid(stackedGameplayCrop(null, Number.NaN, null));
    expectValid(stackedGameplayCrop({ width: 0, height: 0 }, 0.35, null));
    expect(facecamBoxShape(SOURCE)).toMatchObject({ kind: "free" });
    expect(minimumSize(0.3)).toEqual({
      w: 0.05,
      h: Math.max(MIN_RECT_SIZE, MIN_RECT_SIZE / 0.3),
    });
  });

  it("rounds request rects to four decimals inside the frame and above minimum", () => {
    const rounded = toRequestRect({
      x: 0.99999,
      y: 0.99999,
      w: 0.05004,
      h: 0.5,
    });
    expectValid(rounded);
    expect(rounded).toEqual({ x: 0.95, y: 0.5, w: 0.05, h: 0.5 });
    expect(toRequestRect({ x: 0, y: 0, w: 1, h: 1 })).toEqual({
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    });
    const roundedSmall = toRequestRect({
      x: 0.123456,
      y: 0.234567,
      w: 0.345678,
      h: 0.456789,
    });
    expect(roundedSmall).toEqual({
      x: 0.1235,
      y: 0.2346,
      w: 0.3457,
      h: 0.4568,
    });
  });

  it("compares rects with tolerance and null handling", () => {
    const a = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
    expect(sameRect(a, { ...a, x: 0.10005 })).toBe(true);
    expect(sameRect(a, { ...a, x: 0.101 })).toBe(false);
    expect(sameRect(null, undefined)).toBe(true);
    expect(sameRect(null, a)).toBe(false);
    expect(sameRect(a, null)).toBe(false);
    expect(sameRect({ ...a, x: Number.NaN }, a)).toBe(false);
  });

  it("places boxes and pane videos as valid CSS percentages", () => {
    const rect = { x: 0.25, y: 0.5, w: 0.5, h: 0.25 };
    expect(rectPlacement(rect)).toEqual({
      left: "25%",
      top: "50%",
      width: "50%",
      height: "25%",
    });
    for (const ratio of [0.3, 0, -1, Number.NaN]) {
      const placement = paneVideoPlacement(rect, ratio);
      for (const value of Object.values(placement)) {
        expect(value.endsWith("%")).toBe(true);
        expect(value).not.toContain("NaN");
      }
    }
  });
});
