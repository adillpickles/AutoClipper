import { describe, expect, it } from "vitest";

import { MIN_RECT_SIZE, type Rect } from "@/lib/api/types";
import {
  DEFAULT_FACECAM_FRACTION,
  DEFAULT_SOURCE_SIZE,
  FACECAM_GUESS,
  FACECAM_MAX_ASPECT,
  FACECAM_MIN_ASPECT,
  clampRect,
  conformRect,
  cropOnPath,
  defaultMainCrop,
  facecamBoxShape,
  facecamPaneAspect,
  fitAspectInside,
  fitToWidthFraction,
  framingFace,
  initialFacecam,
  keyboardChange,
  mainBoxShape,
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
  usesFacecam,
  usesMainCrop,
  withRatio,
  type BoxShape,
} from "@/lib/crop";
import type { SetupLayout } from "@/lib/profiles";

const SOURCE = DEFAULT_SOURCE_SIZE;
const F = DEFAULT_FACECAM_FRACTION;
const FILL_RATIO = 9 / 16 / (16 / 9);
const MOCK_FACECAM: Rect = { x: 0.02, y: 0.64, w: 0.25, h: 0.32 };

function locked(ratio: number): BoxShape {
  return { kind: "locked", ratio };
}

/** Every rect the editor makes must pass the server's checks (§ 6.1). */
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

describe("aspects and panes", () => {
  it("converts between pixel aspects and normalized ratios", () => {
    expect(sourceAspect(SOURCE)).toBeCloseTo(16 / 9);
    expect(sourceAspect(null)).toBeCloseTo(16 / 9);
    expect(sourceAspect({ width: 0, height: 1080 })).toBeCloseTo(16 / 9);
    expect(sourceAspect({ width: 1440, height: 1080 })).toBeCloseTo(4 / 3);
    expect(toRatio(9 / 16, SOURCE)).toBeCloseTo(FILL_RATIO);
    expect(
      pixelAspect({ x: 0, y: 0, w: FILL_RATIO, h: 1 }, SOURCE),
    ).toBeCloseTo(9 / 16);
  });

  it("gives each layout's panes the shapes of the contract's pane table", () => {
    expect(mainPaneAspect("center_crop", SOURCE, F)).toBeCloseTo(9 / 16);
    // Split facecam: 1080 × 1920·(1−f) below a 1080 × 1920·f facecam.
    expect(mainPaneAspect("stacked", SOURCE, F)).toBeCloseTo(1080 / 1248);
    expect(facecamPaneAspect("stacked", SOURCE, F)).toBeCloseTo(1080 / 672);
    // Screen share: the whole frame fit to width on top, the facecam in the rest.
    expect(mainPaneAspect("screenshare", SOURCE, F)).toBeCloseTo(16 / 9);
    expect(facecamPaneAspect("screenshare", SOURCE, F)).toBeCloseTo(
      1080 / (1920 - 607.5),
    );
    expect(fitToWidthFraction(SOURCE)).toBeCloseTo(607.5 / 1920);
    // Full frame takes no crop at all.
    expect(mainPaneAspect("fit", SOURCE, F)).toBeNull();
    expect(facecamPaneAspect("fit", SOURCE, F)).toBeNull();
    expect(facecamPaneAspect("center_crop", SOURCE, F)).toBeNull();
  });

  it("caps the Screen share top pane at 1248 px so the facecam keeps 35 %", () => {
    expect(screenshareTopFraction(SOURCE)).toBeCloseTo(607.5 / 1920);
    expect(screenshareTopFraction({ width: 1080, height: 1080 })).toBeCloseTo(
      1080 / 1920,
    );
    const vertical = { width: 1080, height: 1920 };
    expect(screenshareTopFraction(vertical)).toBeCloseTo(0.65);
    expect(mainPaneAspect("screenshare", vertical, F)).toBeCloseTo(1080 / 1248);
    expect(facecamPaneAspect("screenshare", vertical, F)).toBeCloseTo(
      1080 / 672,
    );
    // The box starts as the widest band of the frame with the pane's shape.
    const crop = defaultMainCrop("screenshare", vertical, F, null)!;
    expect(crop.w).toBeCloseTo(1);
    expect(pixelAspect(crop, vertical)).toBeCloseTo(1080 / 1248);
    expect(crop.y + crop.h / 2).toBeCloseTo(0.5);
    // The Full frame band isn't capped.
    expect(fitToWidthFraction(vertical)).toBeCloseTo(1);
  });

  it("follows the server's facecam split and keeps it usable", () => {
    expect(mainPaneAspect("stacked", SOURCE, 0.5)).toBeCloseTo(1080 / 960);
    expect(facecamPaneAspect("stacked", SOURCE, 0.25)).toBeCloseTo(1080 / 480);
    // Out-of-range or broken fractions fall back to something that still has two panes.
    expect(mainPaneAspect("stacked", SOURCE, 1)).toBeCloseTo(1080 / 96);
    expect(mainPaneAspect("stacked", SOURCE, Number.NaN)).toBeCloseTo(
      1080 / 1248,
    );
  });

  it("names which layouts take which boxes", () => {
    expect(usesMainCrop("center_crop")).toBe(true);
    expect(usesMainCrop("stacked")).toBe(true);
    expect(usesMainCrop("screenshare")).toBe(true);
    expect(usesMainCrop("fit")).toBe(false);
    expect(usesFacecam("stacked")).toBe(true);
    expect(usesFacecam("screenshare")).toBe(true);
    expect(usesFacecam("center_crop")).toBe(false);
    expect(usesFacecam("fit")).toBe(false);
    expect(mainBoxShape("fit", SOURCE, F)).toBeNull();
    expect(mainBoxShape("center_crop", SOURCE, F)).toEqual({
      kind: "locked",
      ratio: expect.closeTo(FILL_RATIO, 9),
    });
  });

  it("limits the facecam box between 1:2 and 3:1", () => {
    const shape = facecamBoxShape(SOURCE);
    expect(shape).toEqual({
      kind: "free",
      minRatio: expect.closeTo(FACECAM_MIN_ASPECT / (16 / 9), 9),
      maxRatio: expect.closeTo(FACECAM_MAX_ASPECT / (16 / 9), 9),
    });
  });
});

describe("clampRect and moveRect", () => {
  it("moves a box back inside the frame without shrinking it", () => {
    expect(clampRect({ x: 0.9, y: -0.2, w: 0.3, h: 0.5 })).toEqual({
      x: 0.7,
      y: 0,
      w: 0.3,
      h: 0.5,
    });
  });

  it("enforces the minimum and maximum size and replaces broken values", () => {
    expect(clampRect({ x: 0.5, y: 0.5, w: 0.01, h: 2 })).toEqual({
      x: 0.5,
      y: 0,
      w: MIN_RECT_SIZE,
      h: 1,
    });
    const broken = clampRect({
      x: Number.NaN,
      y: Number.POSITIVE_INFINITY,
      w: Number.NaN,
      h: 0.5,
    });
    expectValid(broken);
    expect(broken).toEqual({ x: 0, y: 0, w: 1, h: 0.5 });
  });

  it("stops a dragged box at the edges", () => {
    const box = { x: 0.4, y: 0.1, w: 0.3, h: 0.5 };
    expect(moveRect(box, 0.1, 0.1)).toEqual({ x: 0.5, y: 0.2, w: 0.3, h: 0.5 });
    expect(moveRect(box, 5, -5)).toEqual({ x: 0.7, y: 0, w: 0.3, h: 0.5 });
    expect(moveRect(box, -5, 5)).toEqual({ x: 0, y: 0.5, w: 0.3, h: 0.5 });
  });
});

describe("fitAspectInside and withRatio", () => {
  it("finds the largest centred box of a ratio inside another", () => {
    const wide = fitAspectInside({ x: 0, y: 0, w: 1, h: 1 }, FILL_RATIO);
    expect(wide.h).toBeCloseTo(1);
    expect(wide.w).toBeCloseTo(FILL_RATIO);
    expect(wide.x).toBeCloseTo((1 - FILL_RATIO) / 2);
    const tall = fitAspectInside({ x: 0.1, y: 0.1, w: 0.2, h: 0.8 }, 1);
    expect(tall).toEqual({
      x: 0.1,
      y: expect.closeTo(0.4, 9),
      w: 0.2,
      h: expect.closeTo(0.2, 9),
    });
  });

  it("reshapes a box around its centre, keeping its height", () => {
    const box = { x: 0.3, y: 0, w: 0.4, h: 1 };
    const fill = withRatio(box, FILL_RATIO);
    expect(fill.h).toBeCloseTo(1);
    expect(fill.w).toBeCloseTo(FILL_RATIO);
    expect(fill.x + fill.w / 2).toBeCloseTo(0.5);
    // A box already of that ratio comes back as it is.
    expect(withRatio(fill, FILL_RATIO)).toEqual(fill);
  });

  it("shrinks a reshaped box that would be wider than the frame and stays inside", () => {
    const box = withRatio({ x: 0.7, y: 0.2, w: 0.3, h: 0.8 }, 2);
    expectValid(box);
    expect(box.w / box.h).toBeCloseTo(2);
    expect(box.w).toBeLessThanOrEqual(1);
  });

  it("conforms a free box to its limits and leaves a good one alone", () => {
    const shape = facecamBoxShape(SOURCE);
    const fine = { x: 0.1, y: 0.1, w: 0.25, h: 0.3 };
    expect(conformRect(fine, shape)).toEqual(fine);
    const tooWide = conformRect({ x: 0, y: 0.4, w: 1, h: 0.1 }, shape);
    expect(pixelAspect(tooWide, SOURCE)).toBeCloseTo(FACECAM_MAX_ASPECT);
    const tooTall = conformRect({ x: 0.4, y: 0, w: 0.05, h: 1 }, shape);
    expect(pixelAspect(tooTall, SOURCE)).toBeCloseTo(FACECAM_MIN_ASPECT);
    expectValid(tooTall);
  });
});

describe("resizeRect", () => {
  const fillShape = locked(FILL_RATIO);
  const fill = { x: 0.3, y: 0.2, w: FILL_RATIO * 0.6, h: 0.6 };

  it("keeps a locked box's ratio while a corner is dragged, holding the opposite corner", () => {
    const bigger = resizeRect(fill, "se", { x: 0.5, y: 0.95 }, fillShape);
    expect(bigger.x).toBeCloseTo(fill.x);
    expect(bigger.y).toBeCloseTo(fill.y);
    expect(bigger.w / bigger.h).toBeCloseTo(FILL_RATIO);
    expect(bigger.h).toBeCloseTo(0.75);

    const fromTopLeft = resizeRect(fill, "nw", { x: 0.35, y: 0.5 }, fillShape);
    expect(fromTopLeft.x + fromTopLeft.w).toBeCloseTo(fill.x + fill.w);
    expect(fromTopLeft.y + fromTopLeft.h).toBeCloseTo(fill.y + fill.h);
    expect(fromTopLeft.w / fromTopLeft.h).toBeCloseTo(FILL_RATIO);
  });

  it("follows the side the pointer asks more of", () => {
    // Dragging the east edge far out widens the box even though the pointer stays low.
    const wider = resizeRect(fill, "ne", { x: 0.9, y: 0.75 }, fillShape);
    expect(wider.w).toBeGreaterThan(fill.w);
    expect(wider.w / wider.h).toBeCloseTo(FILL_RATIO);
    expect(wider.y + wider.h).toBeCloseTo(fill.y + fill.h);
  });

  it("stops a locked box at the frame and at the minimum size", () => {
    const capped = resizeRect(fill, "se", { x: 5, y: 5 }, fillShape);
    expectValid(capped);
    expect(capped.y + capped.h).toBeCloseTo(1);
    expect(capped.w / capped.h).toBeCloseTo(FILL_RATIO);

    const tiny = resizeRect(fill, "se", { x: -5, y: -5 }, fillShape);
    expectValid(tiny);
    expect(tiny.w).toBeCloseTo(minimumSize(FILL_RATIO).w);
    expect(tiny.h).toBeCloseTo(minimumSize(FILL_RATIO).h);
    expect(tiny.x).toBeCloseTo(fill.x);
  });

  it("moves a minimum-size box inward when its corner sits against the edge", () => {
    const edge = { x: 0.97, y: 0.9, w: MIN_RECT_SIZE * 0.5, h: 0.1 };
    const result = resizeRect(edge, "nw", { x: 1, y: 1 }, fillShape);
    expectValid(result);
    expect(result.w / result.h).toBeCloseTo(FILL_RATIO);
  });

  it("lets a free box take any shape within its limits", () => {
    const shape = facecamBoxShape(SOURCE);
    const box = { x: 0.1, y: 0.5, w: 0.2, h: 0.3 };
    const changed = resizeRect(box, "se", { x: 0.4, y: 0.7 }, shape);
    expect(changed).toEqual({
      x: 0.1,
      y: 0.5,
      w: expect.closeTo(0.3, 9),
      h: expect.closeTo(0.2, 9),
    });

    const flat = resizeRect(box, "se", { x: 1, y: 0.52 }, shape);
    expectValid(flat);
    expect(pixelAspect(flat, SOURCE)).toBeLessThanOrEqual(
      FACECAM_MAX_ASPECT + 1e-9,
    );
    const thin = resizeRect(box, "sw", { x: 0.29, y: 1 }, shape);
    expectValid(thin);
    expect(pixelAspect(thin, SOURCE)).toBeGreaterThanOrEqual(
      FACECAM_MIN_ASPECT - 1e-9,
    );
    // The opposite (north-east) corner stays where it was.
    expect(thin.x + thin.w).toBeCloseTo(box.x + box.w);
    expect(thin.y).toBeCloseTo(box.y);
  });

  it("never leaves the frame or drops under the minimum, whatever the pointer does", () => {
    const shapes = [fillShape, locked(1.2), facecamBoxShape(SOURCE)];
    const points = [
      { x: -1, y: -1 },
      { x: 2, y: 2 },
      { x: 0.5, y: 0.5 },
      { x: Number.NaN, y: 0.4 },
      { x: 0.31, y: 0.21 },
    ];
    for (const shape of shapes) {
      for (const corner of ["nw", "ne", "sw", "se"] as const) {
        for (const point of points) {
          expectValid(resizeRect(fill, corner, point, shape));
        }
      }
    }
  });
});

describe("scaleRect and keyboardChange", () => {
  const box = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
  const shape = locked(1);

  it("grows and shrinks around the centre, keeping the shape", () => {
    const bigger = scaleRect(box, 1.5, shape);
    expect(bigger.w).toBeCloseTo(0.3);
    expect(bigger.x + bigger.w / 2).toBeCloseTo(0.5);
    const smaller = scaleRect(box, 0.01, shape);
    expect(smaller.w).toBeCloseTo(MIN_RECT_SIZE);
    const huge = scaleRect(box, 100, shape);
    expectValid(huge);
    expect(huge.w).toBeCloseTo(1);
  });

  it("moves 1 % per arrow press and 5 % with Shift, and resizes with + and −", () => {
    expect(keyboardChange(box, "ArrowRight", false, shape)?.x).toBeCloseTo(
      0.41,
    );
    expect(keyboardChange(box, "ArrowLeft", true, shape)?.x).toBeCloseTo(0.35);
    expect(keyboardChange(box, "ArrowUp", false, shape)?.y).toBeCloseTo(0.39);
    expect(keyboardChange(box, "ArrowDown", true, shape)?.y).toBeCloseTo(0.45);
    expect(keyboardChange(box, "+", false, shape)!.w).toBeGreaterThan(box.w);
    expect(keyboardChange(box, "=", false, shape)!.w).toBeGreaterThan(box.w);
    expect(keyboardChange(box, "-", false, shape)!.w).toBeLessThan(box.w);
    expect(keyboardChange(box, "Enter", false, shape)).toBeNull();
    // "+" is Shift+= on many keyboards and "−" needs no Shift, so Shift doesn't change the
    // resize step: one step bigger undoes one step smaller.
    const grown = keyboardChange(box, "+", true, shape)!;
    expect(grown.w).toBeCloseTo(keyboardChange(box, "=", false, shape)!.w, 9);
    expect(keyboardChange(box, "_", true, shape)!.w).toBeCloseTo(
      keyboardChange(box, "-", false, shape)!.w,
      9,
    );
    expect(keyboardChange(grown, "-", false, shape)!.w).toBeCloseTo(box.w, 9);
    // Stops at the edge.
    const edge = { ...box, x: 0.795 };
    expect(keyboardChange(edge, "ArrowRight", true, shape)?.x).toBeCloseTo(0.8);
  });
});

describe("starting boxes", () => {
  it("starts Fill as the centred 9:16 crop of the frame", () => {
    const crop = defaultMainCrop("center_crop", SOURCE, F, MOCK_FACECAM)!;
    expect(crop.h).toBeCloseTo(1);
    expect(crop.w).toBeCloseTo(FILL_RATIO);
    expect(crop.x).toBeCloseTo((1 - FILL_RATIO) / 2);
    expect(crop.y).toBe(0);
  });

  it("moves the Split facecam gameplay box off the facecam when there's room", () => {
    const crop = defaultMainCrop("stacked", SOURCE, F, MOCK_FACECAM)!;
    expect(pixelAspect(crop, SOURCE)).toBeCloseTo(1080 / 1248);
    // Beside the facecam, with the server's 0.005 clearance.
    expect(crop.x).toBeCloseTo(MOCK_FACECAM.x + MOCK_FACECAM.w + 0.005, 6);
    expect(crop.h).toBeCloseTo(1);
    // A facecam that doesn't overlap the centred box leaves it centred.
    const away = defaultMainCrop("stacked", SOURCE, F, {
      x: 0.85,
      y: 0,
      w: 0.1,
      h: 0.2,
    })!;
    expect(away.x + away.w / 2).toBeCloseTo(0.5);
    // Without a facecam it's centred too.
    const none = defaultMainCrop("stacked", SOURCE, F, null)!;
    expect(none.x + none.w / 2).toBeCloseTo(0.5);
  });

  it("places the Split facecam gameplay box exactly where the server's own pane goes", () => {
    // `plan_reframe` with a `StackedLayout` of each facecam (export/reframe.py): the gameplay
    // pane's crop in source pixels.
    const server: [number, number, Rect, [number, number, number, number]][] = [
      [1920, 1080, { x: 0.02, y: 0.64, w: 0.25, h: 0.32 }, [528, 0, 934, 1080]],
      [1920, 1080, { x: 0.52, y: 0.59, w: 0.25, h: 0.32 }, [54, 0, 934, 1080]],
      [1920, 1080, { x: 0.4, y: 0.3, w: 0.2, h: 0.3 }, [492, 0, 934, 1080]],
      [1920, 1080, { x: 0.75, y: 0.05, w: 0.24, h: 0.3 }, [492, 0, 934, 1080]],
      [1920, 1080, { x: 0.3, y: 0, w: 0.4, h: 1 }, [492, 0, 934, 1080]],
      [1920, 1080, { x: 0, y: 0, w: 0.05, h: 0.05 }, [492, 0, 934, 1080]],
      [1280, 720, { x: 0.6123, y: 0.4, w: 0.2, h: 0.3 }, [156, 0, 622, 720]],
      [1440, 1080, { x: 0.05, y: 0.6, w: 0.3, h: 0.35 }, [504, 0, 934, 1080]],
      [1080, 1080, { x: 0.1, y: 0.1, w: 0.3, h: 0.3 }, [72, 0, 934, 1080]],
      [2560, 1080, { x: 0.45, y: 0.7, w: 0.15, h: 0.25 }, [206, 0, 934, 1080]],
      [1919, 1079, { x: 0.333, y: 0.5, w: 0.2, h: 0.3 }, [492, 0, 932, 1078]],
    ];
    for (const [width, height, facecam, expected] of server) {
      const crop = stackedGameplayCrop({ width, height }, F, facecam);
      expect([
        Math.round(crop.x * width),
        Math.round(crop.y * height),
        Math.round(crop.w * width),
        Math.round(crop.h * height),
      ]).toEqual(expected);
      // The request's four decimals land on the same pixels.
      const sent = toRequestRect(crop);
      expect(
        Math.round(sent.x * width) - (Math.round(sent.x * width) % 2),
      ).toBe(expected[0]);
    }
  });

  it("keeps the box centred when moving it off the facecam isn't possible", () => {
    const wideFacecam = { x: 0.2, y: 0, w: 0.6, h: 1 };
    const crop = defaultMainCrop("stacked", SOURCE, F, wideFacecam)!;
    expect(crop.x + crop.w / 2).toBeCloseTo(0.5);
  });

  it("starts Screen share with the whole frame and Full frame with no box", () => {
    expect(defaultMainCrop("screenshare", SOURCE, F, MOCK_FACECAM)).toEqual({
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    });
    expect(defaultMainCrop("fit", SOURCE, F, MOCK_FACECAM)).toBeNull();
  });

  it("fits other source shapes", () => {
    const fourThree = { width: 1440, height: 1080 };
    const crop = defaultMainCrop("center_crop", fourThree, F, null)!;
    expectValid(crop);
    expect(pixelAspect(crop, fourThree)).toBeCloseTo(9 / 16);
    const vertical = { width: 1080, height: 1920 };
    expect(defaultMainCrop("center_crop", vertical, F, null)).toEqual({
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    });
  });

  it("starts the facecam box at the server's facecam, widened to the minimum", () => {
    expect(initialFacecam(MOCK_FACECAM, SOURCE)).toEqual(MOCK_FACECAM);
    const tiny = initialFacecam({ x: 0.98, y: 0.98, w: 0.01, h: 0.02 }, SOURCE);
    expectValid(tiny);
    expect(tiny.w).toBeGreaterThanOrEqual(MIN_RECT_SIZE);
    expect(tiny.h).toBeGreaterThanOrEqual(MIN_RECT_SIZE);
    expect(tiny.x + tiny.w).toBeCloseTo(1);
  });

  it("guesses a bottom-left facecam without framing", () => {
    expect(initialFacecam(null, SOURCE)).toEqual(FACECAM_GUESS);
    const guess = initialFacecam(undefined, SOURCE);
    expect(guess.x).toBeLessThan(0.1);
    expect(guess.y + guess.h).toBeGreaterThan(0.9);
  });
});

describe("requests and placement", () => {
  it("rounds to four decimals and keeps the rounded box inside the frame", () => {
    expect(
      toRequestRect({ x: 0.183_59, y: 0.123_456_7, w: 0.316_41, h: 0.5 }),
    ).toEqual({ x: 0.1836, y: 0.1235, w: 0.3164, h: 0.5 });
    // Against the right edge, rounding both up would poke out: x gives way.
    const edge = toRequestRect({
      x: 0.683_56,
      y: 0.123_456_7,
      w: 0.316_44,
      h: 0.876_543_3,
    });
    expect(edge.x + edge.w).toBeLessThanOrEqual(1);
    expect(edge.y + edge.h).toBeLessThanOrEqual(1);
    expect(edge.w).toBe(0.3164);
    expectValid(toRequestRect({ x: 0.5, y: 0.5, w: 0.049_999, h: 0.5 }));
  });

  it("compares boxes to within rounding", () => {
    const box = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
    expect(sameRect(box, { ...box, x: 0.100_05 })).toBe(true);
    expect(sameRect(box, { ...box, x: 0.11 })).toBe(false);
    expect(sameRect(null, null)).toBe(true);
    expect(sameRect(box, null)).toBe(false);
  });

  it("places a box over the frame in percentages", () => {
    expect(rectPlacement({ x: 0.25, y: 0, w: 0.5, h: 1 })).toEqual({
      left: "25%",
      top: "0%",
      width: "50%",
      height: "100%",
    });
  });

  it("scales and shifts the video so a box fills its pane", () => {
    const crop = defaultMainCrop("center_crop", SOURCE, F, null)!;
    const placement = paneVideoPlacement(crop, FILL_RATIO);
    expect(parseFloat(placement.width)).toBeCloseTo(100 / FILL_RATIO, 2);
    expect(placement.height).toBe("100%");
    expect(parseFloat(placement.left)).toBeCloseTo((-crop.x / crop.w) * 100, 2);
    // The video keeps the source's shape inside a 9:16 pane: (w / h) × 9/16 = 16/9.
    const shape =
      (parseFloat(placement.width) / parseFloat(placement.height)) * (9 / 16);
    expect(shape).toBeCloseTo(16 / 9, 3);
  });

  it("shows the centred part of a box that doesn't match its pane, as the server does", () => {
    // A square facecam box in a wide pane shows its middle band.
    const box = { x: 0.1, y: 0.1, w: 0.2, h: 0.2 * (16 / 9) };
    const paneRatio = toRatio(2, SOURCE);
    const placement = paneVideoPlacement(box, paneRatio);
    const shown = fitAspectInside(box, paneRatio);
    expect(parseFloat(placement.top)).toBeCloseTo(
      (-shown.y / shown.h) * 100,
      2,
    );
    expect(parseFloat(placement.width)).toBeCloseTo(100 / box.w, 2);
  });

  it("trims the facecam pane around the face, where the server puts it", () => {
    // `plan_reframe` (export/reframe.py) with the facecam and its face: the facecam pane's crop
    // in source pixels. The server works in even pixels, so the canvas lands within 2 px.
    const server: [
      SetupLayout,
      number,
      number,
      Rect,
      Rect | null,
      [number, number, number, number],
    ][] = [
      // The mock's face, in the upper middle of the webcam: the pane goes to the box's top.
      [
        "stacked",
        1920,
        1080,
        MOCK_FACECAM,
        { x: 0.09, y: 0.67, w: 0.11, h: 0.16 },
        [38, 690, 480, 298],
      ],
      [
        "stacked",
        1920,
        1080,
        MOCK_FACECAM,
        { x: 0.1, y: 0.9, w: 0.1, h: 0.1 },
        [38, 738, 480, 298],
      ],
      ["stacked", 1920, 1080, MOCK_FACECAM, null, [38, 714, 480, 298]],
      [
        "stacked",
        1920,
        1080,
        { x: 0.7, y: 0.05, w: 0.12, h: 0.4 },
        { x: 0.72, y: 0.08, w: 0.06, h: 0.1 },
        [1344, 68, 230, 142],
      ],
      [
        "screenshare",
        1920,
        1080,
        { x: 0.6, y: 0.6, w: 0.38, h: 0.2 },
        { x: 0.9, y: 0.65, w: 0.05, h: 0.1 },
        [1688, 648, 176, 216],
      ],
      [
        "screenshare",
        1920,
        1080,
        { x: 0.02, y: 0.5, w: 0.2, h: 0.45 },
        { x: 0.08, y: 0.85, w: 0.06, h: 0.1 },
        [38, 560, 384, 466],
      ],
      [
        "stacked",
        1280,
        720,
        { x: 0.05, y: 0.6, w: 0.3, h: 0.35 },
        { x: 0.25, y: 0.62, w: 0.08, h: 0.12 },
        [64, 432, 384, 238],
      ],
    ];
    for (const [layout, width, height, facecam, face, expected] of server) {
      const source = { width, height };
      const ratio = toRatio(facecamPaneAspect(layout, source, F)!, source);
      const shown = fitAspectInside(facecam, ratio, face);
      const pixels = [
        shown.x * width,
        shown.y * height,
        shown.w * width,
        shown.h * height,
      ];
      pixels.forEach((value, index) => {
        expect(Math.abs(value - expected[index])).toBeLessThanOrEqual(2);
      });
      // The pane shows that part.
      const placement = paneVideoPlacement(facecam, ratio, face);
      expect(parseFloat(placement.top)).toBeCloseTo(
        (-shown.y / shown.h) * 100,
        2,
      );
      expect(parseFloat(placement.left)).toBeCloseTo(
        (-shown.x / shown.w) * 100,
        2,
      );
    }
  });

  it("reads the framing's face, when there's a usable one", () => {
    const face = { x: 0.09, y: 0.67, w: 0.11, h: 0.16 };
    expect(framingFace({ face })).toEqual(face);
    // Older servers don't send one.
    expect(framingFace({})).toBeNull();
    expect(framingFace(null)).toBeNull();
    expect(framingFace({ face: null })).toBeNull();
    expect(framingFace({ face: { x: 0.1, y: 0.1, w: 0, h: 0.1 } })).toBeNull();
    expect(
      framingFace({ face: { x: Number.NaN, y: 0.1, w: 0.1, h: 0.1 } }),
    ).toBeNull();
  });
});

describe("cropOnPath", () => {
  const BOX: Rect = { x: 0.342, y: 0, w: 0.316, h: 1 };
  const middleAt = (path: Parameters<typeof cropOnPath>[1], timeS: number) => {
    const box = cropOnPath(BOX, path, timeS);
    return box.x + box.w / 2;
  };

  it("stands still between moves, jumps at once and eases in and out", () => {
    const path = [
      { at_s: 100, x: 0.3, ease_s: 0 },
      { at_s: 110, x: 0.7, ease_s: 0 },
      { at_s: 120, x: 0.5, ease_s: 1 },
    ];
    expect(middleAt(path, 90)).toBeCloseTo(0.3, 6); // before the clip
    expect(middleAt(path, 109.99)).toBeCloseTo(0.3, 6);
    expect(middleAt(path, 110)).toBeCloseTo(0.7, 6);
    expect(middleAt(path, 120)).toBeCloseTo(0.7, 6);
    // The renderer's curve: a quarter of the time is 5/32 of the way.
    expect(middleAt(path, 120.25)).toBeCloseTo(0.7 - 0.2 * (5 / 32), 6);
    expect(middleAt(path, 120.5)).toBeCloseTo(0.6, 6);
    expect(middleAt(path, 200)).toBeCloseTo(0.5, 6);
  });

  it("keeps the box's size and stays inside the frame", () => {
    const box = cropOnPath(BOX, [{ at_s: 0, x: 0.02, ease_s: 0 }], 5);
    expect(box).toEqual({ x: 0, y: 0, w: 0.316, h: 1 });
  });
});
