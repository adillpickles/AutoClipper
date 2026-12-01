import { describe, expect, it } from "vitest";

import {
  pressTarget,
  RELEASE_FACTOR,
  SNAP_PX,
  SNAP_TOUCH_PX,
  snapRadius,
  snapToMoment,
} from "./snap";

// A 360 s VOD on a 360 px track: 1 px is 1 s.
const VIEW = 360;
const TRACK = 360;
const TARGETS = [100, 260];

describe("snapRadius", () => {
  it("gives a finger a wider magnet than a mouse or pen", () => {
    expect(snapRadius("mouse")).toBe(SNAP_PX);
    expect(snapRadius("pen")).toBe(SNAP_PX);
    expect(snapRadius("touch")).toBe(SNAP_TOUCH_PX);
    expect(snapRadius(undefined)).toBe(SNAP_PX);
    expect(SNAP_TOUCH_PX).toBeGreaterThan(SNAP_PX);
  });
});

describe("snapToMoment", () => {
  const snap = (rawS: number, heldS: number | null = null, trackPx = TRACK) =>
    snapToMoment({ rawS, targets: TARGETS, view: VIEW, trackPx, heldS });

  it("follows the pointer away from every moment", () => {
    expect(snap(180)).toEqual({ timeS: 180, targetS: null });
  });

  it("snaps to a moment's start within the radius, from either side", () => {
    expect(snap(260 - SNAP_PX)).toEqual({ timeS: 260, targetS: 260 });
    expect(snap(260 + SNAP_PX)).toEqual({ timeS: 260, targetS: 260 });
    expect(snap(260 - SNAP_PX - 1)).toEqual({
      timeS: 260 - SNAP_PX - 1,
      targetS: null,
    });
  });

  it("holds a snapped start until the pointer is dragged on past the release distance", () => {
    const release = SNAP_PX * RELEASE_FACTOR;
    expect(snap(260 + SNAP_PX + 5, 260)).toEqual({ timeS: 260, targetS: 260 });
    expect(snap(260 + release, 260)).toEqual({ timeS: 260, targetS: 260 });
    expect(snap(260 + release + 1, 260)).toEqual({
      timeS: 260 + release + 1,
      targetS: null,
    });
  });

  it("picks the nearest of two starts in range", () => {
    const close = snapToMoment({
      rawS: 108,
      targets: [100, 112],
      view: VIEW,
      trackPx: TRACK,
    });
    expect(close).toEqual({ timeS: 112, targetS: 112 });
  });

  it("measures the magnet in pixels, so a long VOD on a narrow track snaps from further away in time", () => {
    // 2 hours on 360 px: 20 s a pixel, so 200 s is 10 px.
    const long = snapToMoment({
      rawS: 3800,
      targets: [4000],
      view: 7200,
      trackPx: 360,
    });
    expect(long).toEqual({ timeS: 4000, targetS: 4000 });
  });

  it("ignores starts outside the shown window, and snaps nothing without a measured track", () => {
    expect(
      snapToMoment({
        rawS: 205,
        targets: [195],
        view: { startS: 200, endS: 300 },
        trackPx: TRACK,
      }),
    ).toEqual({ timeS: 205, targetS: null });
    expect(snap(259, null, 0)).toEqual({ timeS: 259, targetS: null });
    expect(
      snapToMoment({ rawS: 10, targets: [], view: VIEW, trackPx: TRACK }),
    ).toEqual({ timeS: 10, targetS: null });
  });

  it("forgets a held start that is no longer a target", () => {
    expect(snap(140, 130)).toEqual({ timeS: 140, targetS: null });
  });
});

describe("pressTarget", () => {
  const moments = [
    { start_s: 118, end_s: 148, rank: 1 },
    { start_s: 130, end_s: 165, rank: 2 },
    { start_s: 260, end_s: 290, rank: 3 },
  ];
  const press = (rawS: number) =>
    pressTarget({ rawS, moments, view: VIEW, trackPx: TRACK });

  it("plays a pressed moment from its start, the best rank where moments overlap", () => {
    expect(press(140)).toEqual({ timeS: 118, targetS: 118 });
    expect(press(160)).toEqual({ timeS: 130, targetS: 130 });
    expect(press(289)).toEqual({ timeS: 260, targetS: 260 });
  });

  it("snaps a press just before a moment, and leaves one far from any alone", () => {
    expect(press(252)).toEqual({ timeS: 260, targetS: 260 });
    expect(press(20)).toEqual({ timeS: 20, targetS: null });
  });
});
