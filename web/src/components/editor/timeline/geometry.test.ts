import { describe, expect, it } from "vitest";

import { trimError, type TrimBounds } from "@/lib/trim";

import {
  boundsWithin,
  clamp,
  clipTime,
  contentWidth,
  cutSpan,
  dragEdge,
  edgeLimits,
  fallbackSpan,
  filmstripSlots,
  MIN_TILE_SHARE,
  formatEdgeTime,
  formatTimecode,
  initialPxPerS,
  labelsInView,
  MAX_CONTENT_PX,
  MAX_PX_PER_S,
  MIN_RANGE_PX,
  moveEdgeTo,
  pxPerSToSlider,
  requestSpan,
  rulerLabel,
  rulerLabelWidth,
  rulerTicks,
  scrollToShow,
  setInAt,
  setOutAt,
  sliderToPxPerS,
  snapTime,
  stepEdge,
  timeToX,
  xToTime,
  zoomRange,
  type View,
} from "./geometry";

const VIEW: View = { startS: 100, endS: 200, pxPerS: 10 };
const BOUNDS: TrimBounds = { minStartS: 88, maxEndS: 178, maxDurationS: 90 };
const CLIP = { start_s: 118, end_s: 148 };

describe("time and x", () => {
  it("maps time to x at the view's zoom and back", () => {
    expect(timeToX(100, VIEW)).toBe(0);
    expect(timeToX(150, VIEW)).toBe(500);
    expect(xToTime(500, VIEW)).toBe(150);
    expect(contentWidth(VIEW)).toBe(1000);
  });

  it("keeps x outside the lanes inside the span", () => {
    expect(xToTime(-40, VIEW)).toBe(100);
    expect(xToTime(5000, VIEW)).toBe(200);
    expect(xToTime(10, { ...VIEW, pxPerS: 0 })).toBe(100);
  });

  it("clamps", () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-1, 0, 3)).toBe(0);
    expect(clamp(2, 0, 3)).toBe(2);
  });
});

describe("zoom", () => {
  it("runs from fit to the closest zoom", () => {
    const range = zoomRange(1000, { startS: 0, endS: 100 });
    expect(range.min).toBe(10);
    expect(range.max).toBe(MAX_PX_PER_S);
  });

  it("caps the closest zoom so the lanes stay under the widest size", () => {
    const range = zoomRange(1000, { startS: 0, endS: 180 });
    expect(range.max).toBeCloseTo(MAX_CONTENT_PX / 180);
    expect(range.max * 180).toBeLessThanOrEqual(MAX_CONTENT_PX + 1e-6);
  });

  it("never lets the closest zoom be wider than fit on a short span", () => {
    const range = zoomRange(2000, { startS: 0, endS: 5 });
    expect(range.min).toBe(400);
    expect(range.max).toBe(400);
    expect(sliderToPxPerS(0.7, range)).toBe(400);
    expect(pxPerSToSlider(400, range)).toBe(0);
  });

  it("maps the slider logarithmically and back", () => {
    const range = { min: 10, max: 160 };
    expect(sliderToPxPerS(0, range)).toBe(10);
    expect(sliderToPxPerS(1, range)).toBeCloseTo(160);
    expect(sliderToPxPerS(0.5, range)).toBeCloseTo(40);
    expect(pxPerSToSlider(40, range)).toBeCloseTo(0.5);
    expect(sliderToPxPerS(2, range)).toBeCloseTo(160);
    expect(pxPerSToSlider(5, range)).toBe(0);
    expect(pxPerSToSlider(1000, range)).toBe(1);
  });

  it("starts at fit when the trimmed range is wide enough to grab", () => {
    const span = { startS: 0, endS: 180 };
    const px = initialPxPerS(1400, span, { startS: 50, endS: 80 });
    expect(px).toBeCloseTo(1400 / 180);
  });

  it("starts closer on a phone, with the range filling 60% of the viewport", () => {
    const span = { startS: 0, endS: 180 };
    const px = initialPxPerS(343, span, { startS: 50, endS: 80 });
    expect(30 * (343 / 180)).toBeLessThan(MIN_RANGE_PX);
    expect(px).toBeCloseTo((343 * 0.6) / 30);
  });

  it("keeps the starting zoom inside the zoom range for a tiny clip", () => {
    const span = { startS: 0, endS: 180 };
    const range = zoomRange(343, span);
    expect(initialPxPerS(343, span, { startS: 10, endS: 10.5 })).toBe(
      range.max,
    );
  });

  it("scrolls a time to an offset in the viewport, within the scrollable range", () => {
    expect(scrollToShow(150, 200, VIEW, 400)).toBe(300);
    expect(scrollToShow(101, 200, VIEW, 400)).toBe(0);
    expect(scrollToShow(199, 0, VIEW, 400)).toBe(600);
    expect(scrollToShow(150, 0, VIEW, 2000)).toBe(0);
  });
});

describe("ruler", () => {
  it("labels every 10 s with 2 s ticks at fit on a desktop", () => {
    const ticks = rulerTicks({ startS: 0, endS: 180, pxPerS: 1400 / 180 });
    const labels = ticks.filter((tick) => tick.major);
    expect(labels.map((tick) => tick.label).slice(0, 3)).toEqual([
      "0:00",
      "0:10",
      "0:20",
    ]);
    expect(labels).toHaveLength(19);
    expect(ticks[1].timeS).toBe(2);
    expect(ticks[1].label).toBeNull();
  });

  it("keeps labels at least the minimum apart and drops minor ticks that would crowd", () => {
    const view = { startS: 0, endS: 180, pxPerS: 343 / 180 };
    const ticks = rulerTicks(view);
    const majors = ticks.filter((tick) => tick.major);
    expect(majors[1].timeS - majors[0].timeS).toBe(60);
    expect(
      ticks.every((tick, i) => i === 0 || tick.timeS > ticks[i - 1].timeS),
    ).toBe(true);
    const gaps = ticks.slice(1).map((tick, i) => tick.timeS - ticks[i].timeS);
    expect(Math.min(...gaps) * view.pxPerS).toBeGreaterThanOrEqual(6);
  });

  it("labels tenths when zoomed all the way in", () => {
    const ticks = rulerTicks({ startS: 61, endS: 63, pxPerS: 160 });
    const labels = ticks.filter((tick) => tick.major).map((tick) => tick.label);
    expect(labels).toEqual(["1:01.0", "1:01.5", "1:02.0", "1:02.5", "1:03.0"]);
    expect(ticks).toHaveLength(21);
  });

  it("starts at the first tick inside an offset span", () => {
    const ticks = rulerTicks({ startS: 43.3, endS: 60, pxPerS: 10 });
    expect(ticks[0].timeS).toBe(44);
    expect(ticks.find((tick) => tick.major)?.timeS).toBe(50);
  });

  it("is empty for an empty span or no zoom", () => {
    expect(rulerTicks({ startS: 5, endS: 5, pxPerS: 10 })).toEqual([]);
    expect(rulerTicks({ startS: 0, endS: 5, pxPerS: 0 })).toEqual([]);
  });

  it("keeps only the labels that fit wholly in view", () => {
    const view: View = { startS: 0, endS: 100, pxPerS: 10 };
    const ticks = rulerTicks(view);
    // "0:30" is 2 + 3 × 7 + 3.5 = 26.5 px wide, centred on x = 300.
    expect(rulerLabelWidth("0:30")).toBe(26.5);
    const shown = (left: number, right: number) =>
      labelsInView(ticks, view, left, right).map((tick) => tick.label);
    expect(shown(290, 700)).toEqual(["0:40", "0:50", "1:00"]);
    expect(shown(286.75, 700)).toEqual(["0:30", "0:40", "0:50", "1:00"]);
    expect(shown(-20, 413.25)).toEqual([
      "0:00",
      "0:10",
      "0:20",
      "0:30",
      "0:40",
    ]);
    expect(shown(-20, 413.2)).toEqual(["0:00", "0:10", "0:20", "0:30"]);
  });

  it("formats labels as VOD time", () => {
    expect(rulerLabel(3725, 10)).toBe("1:02:05");
    expect(rulerLabel(90.5, 0.5)).toBe("1:30.5");
  });
});

describe("spans", () => {
  it("keeps a span within the limit as it is", () => {
    expect(cutSpan({ startS: 10, endS: 100 }, CLIP, 180)).toEqual({
      startS: 10,
      endS: 100,
    });
  });

  it("cuts a long span to the limit centred on the clip", () => {
    expect(cutSpan({ startS: 0, endS: 360 }, CLIP, 180)).toEqual({
      startS: 43,
      endS: 223,
    });
  });

  it("takes the limit at the span's end nearest the clip when it can't centre", () => {
    expect(
      cutSpan({ startS: 0, endS: 360 }, { start_s: 5, end_s: 20 }, 180),
    ).toEqual({ startS: 0, endS: 180 });
    expect(
      cutSpan({ startS: 0, endS: 360 }, { start_s: 340, end_s: 358 }, 180),
    ).toEqual({ startS: 180, endS: 360 });
  });

  it("asks for the trim handles' reach, cut to 600 s around the clip", () => {
    expect(requestSpan({ minStartS: 88, maxEndS: 178 }, CLIP)).toEqual({
      startS: 88,
      endS: 178,
    });
    expect(
      requestSpan(
        { minStartS: 0, maxEndS: 7200 },
        { start_s: 3600, end_s: 3630 },
      ),
    ).toEqual({ startS: 3315, endS: 3915 });
  });

  it("lays out the server's span before it answers", () => {
    expect(fallbackSpan({ minStartS: 0, maxEndS: 360 }, CLIP, 360)).toEqual({
      startS: 43,
      endS: 223,
    });
    expect(fallbackSpan(null, CLIP, 360)).toEqual({ startS: 88, endS: 178 });
    expect(fallbackSpan(null, { start_s: 5, end_s: 20 }, 30)).toEqual({
      startS: 0,
      endS: 30,
    });
  });

  it("falls back to the clip itself when nothing else is usable", () => {
    expect(fallbackSpan({ minStartS: 50, maxEndS: 50 }, CLIP, 360)).toEqual({
      startS: 118,
      endS: 148,
    });
  });

  it("keeps the export bounds inside the span on screen", () => {
    expect(boundsWithin(BOUNDS, { startS: 100, endS: 170 })).toEqual({
      minStartS: 100,
      maxEndS: 170,
      maxDurationS: 90,
    });
    expect(boundsWithin(BOUNDS, { startS: 0, endS: 360 })).toEqual(BOUNDS);
    // No overlap: the bounds stay as they are.
    expect(boundsWithin(BOUNDS, { startS: 200, endS: 260 })).toEqual(BOUNDS);
  });
});

describe("filmstrip slots", () => {
  const view: View = { startS: 0, endS: 40, pxPerS: 10 };

  it("gives evenly spaced frames equal slots, each tile centred on its frame", () => {
    const slots = filmstripSlots([5, 15, 25, 35], view, 100);
    expect(slots.map((slot) => [slot.left, slot.width])).toEqual([
      [0, 100],
      [100, 100],
      [200, 100],
      [300, 100],
    ]);
    expect(slots.map((slot) => slot.copies)).toEqual([[0], [0], [0], [0]]);
  });

  it("clips a tile wider than its slot around its frame", () => {
    const slots = filmstripSlots([5, 15, 25, 35], view, 160);
    expect(slots[1].copies).toEqual([-30]);
  });

  it("repeats a tile both ways when zoomed in past its width", () => {
    const zoomed = { ...view, pxPerS: 40 };
    const slots = filmstripSlots([5, 15, 25, 35], zoomed, 100);
    expect(slots[0].width).toBe(400);
    // Centred on 5 s (x = 200): 150, then repeats to fill 0–400.
    expect(slots[0].copies).toEqual([-50, 50, 150, 250, 350]);
  });

  it("places tiles by their frame times when they aren't evenly spaced", () => {
    // After a gap the second tile shows a later frame; past the video's end the last two show
    // its last frame: the first of them fills the tail, the copy adds nothing.
    const slots = filmstripSlots([5, 18, 30, 30], view, 100);
    expect(slots.map((slot) => [slot.index, slot.left, slot.width])).toEqual([
      [0, 0, 115],
      [1, 115, 125],
      [2, 240, 160],
    ]);
    // Each tile stays centred on its frame: 30 s is x = 300.
    expect(slots[2].copies).toEqual([-90, 10, 110]);
  });

  it("uses fewer, wider tiles where they'd be slivers (a phone)", () => {
    // 30 tiles 6 px apart, each 40 px wide: every 4th, so each slot shows at least half a tile.
    const phone: View = { startS: 0, endS: 90, pxPerS: 2 };
    const times = Array.from({ length: 30 }, (_, k) => 1.5 + 3 * k);
    const slots = filmstripSlots(times, phone, 40);
    expect(slots.map((slot) => slot.index)).toEqual([
      0, 4, 8, 12, 16, 20, 24, 28,
    ]);
    for (const slot of slots.slice(1, -1)) {
      expect(slot.width).toBeCloseTo(24);
      expect(slot.width).toBeGreaterThanOrEqual(40 * MIN_TILE_SHARE);
    }
    // Still the whole lane, each sampled tile centred on its own frame.
    const last = slots[slots.length - 1];
    expect(slots[0].left).toBe(0);
    expect(last.left + last.width).toBe(180);
    // Tile 4 shows 13.5 s (x = 27): drawn from x = 7, 8 px before its slot at 15.
    expect(slots[1].copies).toEqual([-8]);
    // Zoomed in, every tile comes back.
    expect(filmstripSlots(times, { ...phone, pxPerS: 8 }, 40)).toHaveLength(30);
  });

  it("keeps out-of-order and out-of-span times from pushing slots backwards", () => {
    const slots = filmstripSlots([-5, 20, 10, 99], view, 100);
    for (let i = 1; i < slots.length; i += 1) {
      expect(slots[i].left).toBeGreaterThanOrEqual(slots[i - 1].left);
    }
    const last = slots[slots.length - 1];
    expect(last.left + last.width).toBe(400);
  });

  it("is empty without tiles or a size", () => {
    expect(filmstripSlots([], view, 100)).toEqual([]);
    expect(filmstripSlots([5], view, 0)).toEqual([]);
  });
});

describe("snapping and dragging", () => {
  const trim = { startS: 118, endS: 148 };
  const targets = [118, 148];

  it("snaps to the nearest target within the threshold", () => {
    expect(snapTime(118.3, targets, 0.5)).toBe(118);
    expect(snapTime(119, targets, 0.5)).toBeNull();
    expect(snapTime(133, [130, 134], 5)).toBe(134);
  });

  it("drags an edge to tenths, leaving the other edge where it was", () => {
    const pause = { startS: 118.37, endS: 148 };
    const result = dragEdge(pause, "end", 152.34, BOUNDS, targets, 0.2);
    expect(result).toEqual({
      trim: { startS: 118.37, endS: 152.3 },
      snapped: false,
    });
  });

  it("snaps a dragged edge exactly onto an original edge", () => {
    const moved = { startS: 110.4, endS: 148 };
    const result = dragEdge(moved, "start", 118.12, BOUNDS, [118.37, 148], 0.3);
    expect(result).toEqual({
      trim: { startS: 118.37, endS: 148 },
      snapped: true,
    });
  });

  it("doesn't snap to an edge that would make an invalid trim", () => {
    // The start can't snap onto the end.
    const result = dragEdge(trim, "start", 147.9, BOUNDS, targets, 0.5);
    expect(result.snapped).toBe(false);
    expect(result.trim).toEqual({ startS: 147.5, endS: 148 });
  });

  it("clamps a drag to the export bounds and the longest clip", () => {
    expect(dragEdge(trim, "start", 10, BOUNDS, [], 0).trim).toEqual({
      startS: 88,
      endS: 148,
    });
    expect(dragEdge(trim, "end", 500, BOUNDS, [], 0).trim).toEqual({
      startS: 118,
      endS: 178,
    });
    const long = { startS: 88, endS: 120 };
    const capped = dragEdge(
      long,
      "end",
      200,
      { ...BOUNDS, maxEndS: 300, maxDurationS: 60 },
      [],
      0,
    ).trim;
    expect(capped).toEqual({ startS: 88, endS: 148 });
    expect(
      trimError(capped, { ...BOUNDS, maxEndS: 300, maxDurationS: 60 }),
    ).toBeNull();
  });

  it("keeps the shortest clip when an edge is dragged past the other", () => {
    expect(dragEdge(trim, "end", 100, BOUNDS, [], 0).trim).toEqual({
      startS: 118,
      endS: 118.5,
    });
  });

  it("reports how far each edge can go", () => {
    expect(edgeLimits(trim, "start", BOUNDS)).toEqual([88, 147.5]);
    expect(edgeLimits(trim, "end", BOUNDS)).toEqual([118.5, 178]);
    expect(
      edgeLimits(trim, "end", { ...BOUNDS, maxEndS: 300, maxDurationS: 60 }),
    ).toEqual([118.5, 178]);
    expect(
      edgeLimits(trim, "start", { ...BOUNDS, maxDurationS: null }),
    ).toEqual([88, 147.5]);
  });

  it("steps and moves an edge like the nudges", () => {
    expect(stepEdge(trim, "start", -0.1, BOUNDS)).toEqual({
      startS: 117.9,
      endS: 148,
    });
    expect(stepEdge(trim, "end", 1, BOUNDS)).toEqual({
      startS: 118,
      endS: 149,
    });
    expect(moveEdgeTo(trim, "end", 177.96, BOUNDS)).toEqual({
      startS: 118,
      endS: 178,
    });
    expect(moveEdgeTo(trim, "start", 0, BOUNDS)).toEqual({
      startS: 88,
      endS: 148,
    });
  });
});

describe("in and out at the playhead", () => {
  const trim = { startS: 118, endS: 148 };

  it("sets the start (I) and end (O) inside the clip", () => {
    expect(setInAt(trim, 125.04, BOUNDS)).toEqual({ startS: 125, endS: 148 });
    expect(setOutAt(trim, 140.36, BOUNDS)).toEqual({
      startS: 118,
      endS: 140.4,
    });
  });

  it("moves the start earlier and the end later", () => {
    expect(setInAt(trim, 100, BOUNDS)).toEqual({ startS: 100, endS: 148 });
    expect(setOutAt(trim, 170, BOUNDS)).toEqual({ startS: 118, endS: 170 });
  });

  it("keeps the clip's length when I is past the end or O before the start", () => {
    expect(setInAt(trim, 150, BOUNDS)).toEqual({ startS: 150, endS: 178 });
    expect(setOutAt(trim, 110, BOUNDS)).toEqual({ startS: 88, endS: 110 });
    // Within the last half second of the end, too.
    expect(setInAt(trim, 147.8, BOUNDS)).toEqual({
      startS: 147.8,
      endS: 177.8,
    });
  });

  it("stays within the bounds and the longest clip", () => {
    const tight = { ...BOUNDS, maxDurationS: 40 };
    expect(setInAt(trim, 90, tight)).toEqual({ startS: 108, endS: 148 });
    expect(setOutAt(trim, 177, tight)).toEqual({ startS: 118, endS: 158 });
    expect(trimError(setInAt(trim, 90, tight), tight)).toBeNull();
  });
});

describe("readouts", () => {
  it("formats the toolbar time", () => {
    expect(formatTimecode(12.4)).toBe("00:12.40");
    expect(formatTimecode(37.049)).toBe("00:37.05");
    expect(formatTimecode(65.5)).toBe("01:05.50");
    expect(formatTimecode(3725.25)).toBe("1:02:05.25");
    expect(formatTimecode(-2.1)).toBe("-00:02.10");
    expect(formatTimecode(-0.001)).toBe("00:00.00");
    expect(formatTimecode(Number.NaN)).toBe("00:00.00");
  });

  it("holds the clip time within the clip and says when the playhead is outside", () => {
    const trim = { startS: 118, endS: 148 };
    expect(clipTime(130.4, trim)).toEqual({
      atS: 12.400000000000006,
      lengthS: 30,
      outside: false,
    });
    expect(clipTime(205, trim)).toEqual({
      atS: 30,
      lengthS: 30,
      outside: true,
    });
    expect(clipTime(100, trim)).toEqual({ atS: 0, lengthS: 30, outside: true });
    // An edge, or a hair past it from frame rounding, is on the clip.
    expect(clipTime(148.004, trim).outside).toBe(false);
    expect(clipTime(117.996, trim).outside).toBe(false);
    expect(clipTime(Number.NaN, trim)).toEqual({
      atS: 0,
      lengthS: 30,
      outside: false,
    });
  });

  it("formats an edge as VOD time to tenths", () => {
    expect(formatEdgeTime(118.37)).toBe("1:58.4");
    expect(formatEdgeTime(59.96)).toBe("1:00.0");
    expect(formatEdgeTime(3600)).toBe("1:00:00.0");
  });
});
