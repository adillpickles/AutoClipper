// Magnetic snapping for the stream timeline's playhead (#309). While the pointer drags along the
// track, the playhead jumps to a top moment's start once the pointer comes within a few pixels of
// it, holds there while the pointer stays close, and lets go once the pointer is dragged on past a
// wider release distance (hysteresis, so it doesn't flicker at the edge of the magnet). Distances
// are in pixels of the track, so the magnet feels the same on a phone and on a wide screen.

import type { Candidate } from "@/lib/api/types";

import { toWindow, type TimeWindow } from "./geometry";

/** How close (px) a mouse or pen must come to a top moment's start for the playhead to snap. */
export const SNAP_PX = 12;

/** A finger is less precise, so its magnet is wider. */
export const SNAP_TOUCH_PX = 20;

/** Once snapped, the pointer must move this many times the radius away to let go. */
export const RELEASE_FACTOR = 1.75;

export interface SnapResult {
  /** Where the playhead goes: the moment's start when snapped, else the pointer's time. */
  timeS: number;
  /** The start the playhead is held at, or `null` when it follows the pointer. */
  targetS: number | null;
}

/** The magnet's radius for a pointer type (`touch` gets the wider one). */
export function snapRadius(pointerType: string | null | undefined): number {
  return pointerType === "touch" ? SNAP_TOUCH_PX : SNAP_PX;
}

/**
 * Snap `rawS` (the time under the pointer) to the nearest of `targets` within `radiusPx`. When
 * `heldS` is a target the playhead is already held at, it stays there until the pointer is more
 * than `radiusPx * RELEASE_FACTOR` away. Targets outside the shown window never attract. Without a
 * measured track (`trackPx` 0) nothing snaps.
 */
export function snapToMoment({
  rawS,
  targets,
  view,
  trackPx,
  radiusPx = SNAP_PX,
  heldS = null,
}: {
  rawS: number;
  targets: readonly number[];
  view: number | TimeWindow;
  trackPx: number;
  radiusPx?: number;
  heldS?: number | null;
}): SnapResult {
  const { startS, endS } = toWindow(view);
  if (!(trackPx > 0) || targets.length === 0) {
    return { timeS: rawS, targetS: null };
  }
  const pxPerS = trackPx / (endS - startS);
  const distancePx = (target: number) => Math.abs(rawS - target) * pxPerS;
  if (
    heldS !== null &&
    targets.includes(heldS) &&
    distancePx(heldS) <= radiusPx * RELEASE_FACTOR
  ) {
    return { timeS: heldS, targetS: heldS };
  }
  let best: number | null = null;
  let bestPx = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    if (target < startS || target > endS) continue;
    const px = distancePx(target);
    if (px <= radiusPx && px < bestPx) {
      best = target;
      bestPx = px;
    }
  }
  return best === null
    ? { timeS: rawS, targetS: null }
    : { timeS: best, targetS: best };
}

/**
 * Where a press (a click or a tap, before any drag) puts the playhead: the start of the best top
 * moment under it, so clicking a moment plays it from its beginning; otherwise the magnet's answer.
 */
export function pressTarget<
  T extends Pick<Candidate, "start_s" | "end_s" | "rank">,
>({
  rawS,
  moments,
  view,
  trackPx,
  radiusPx = SNAP_PX,
}: {
  rawS: number;
  moments: readonly T[];
  view: number | TimeWindow;
  trackPx: number;
  radiusPx?: number;
}): SnapResult {
  let inside: T | null = null;
  for (const moment of moments) {
    if (rawS >= moment.start_s && rawS < moment.end_s) {
      if (inside === null || moment.rank < inside.rank) inside = moment;
    }
  }
  if (inside) return { timeS: inside.start_s, targetS: inside.start_s };
  return snapToMoment({
    rawS,
    targets: moments.map((m) => m.start_s),
    view,
    trackPx,
    radiusPx,
  });
}
