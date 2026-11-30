// Pure geometry for the clip editor's timeline (#272): time ↔ x at a zoom, the zoom slider, ruler
// ticks, the filmstrip's tiles, the span the editor asks for, and trimming by drag, keys and the
// playhead on top of `lib/trim.ts`. Times are VOD seconds; x is CSS pixels from the span's start.

import { formatTime } from "@/lib/format";
import {
  clampTrim,
  MIN_TRIM_DURATION_S,
  nudgeEnd,
  nudgeStart,
  trimError,
  type TrimBounds,
  type TrimInterval,
} from "@/lib/trim";

/** One frame for the ←/→ keys; previews and exports are 30 fps. */
export const FRAME_S = 1 / 30;
/** The longest span the timeline endpoint accepts (contract § 6.8). */
export const MAX_REQUEST_SPAN_S = 600;
/** The longest span it serves: twice the longest export (§ 6.8). */
export const MAX_SERVED_SPAN_S = 180;
/** The span the endpoint defaults to: the clip plus this much on each side (§ 6.8). */
export const DEFAULT_MARGIN_S = 30;
/** Closest zoom: a frame is about 5 px wide. */
export const MAX_PX_PER_S = 160;
/** Widest the lanes get, so a long span at the closest zoom stays a sane element size. */
export const MAX_CONTENT_PX = 24_000;
/** How close (in pixels) a dragged edge has to come to an original edge to snap to it. */
export const SNAP_PX = 8;
/** At the starting zoom the trimmed range is at least this wide, so both handles can be grabbed. */
export const MIN_RANGE_PX = 160;
/** Ruler labels at least this far apart. */
export const MIN_LABEL_PX = 72;
/** Minor ruler ticks at least this far apart, else none. */
const MIN_MINOR_PX = 6;

const EPSILON = 1e-9;

export interface Span {
  startS: number;
  endS: number;
}

/** A span laid out at a zoom: x = (t − startS) · pxPerS. */
export interface View extends Span {
  pxPerS: number;
}

export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

export function spanLength(span: Span): number {
  return Math.max(0, span.endS - span.startS);
}

export function timeToX(timeS: number, view: View): number {
  return (timeS - view.startS) * view.pxPerS;
}

/** The time at `x`, kept inside the span. */
export function xToTime(x: number, view: View): number {
  if (!(view.pxPerS > 0)) return view.startS;
  return clamp(view.startS + x / view.pxPerS, view.startS, view.endS);
}

export function contentWidth(view: View): number {
  return spanLength(view) * view.pxPerS;
}

// --- Zoom ------------------------------------------------------------------------------------

export interface ZoomRange {
  /** Fit: the whole span in the viewport. */
  min: number;
  max: number;
}

/** Fit is the least zoom; the closest keeps the lanes under `MAX_CONTENT_PX` wide. */
export function zoomRange(viewportPx: number, span: Span): ZoomRange {
  const length = Math.max(spanLength(span), EPSILON);
  const fit = Math.max(viewportPx, 1) / length;
  const closest = Math.min(MAX_PX_PER_S, MAX_CONTENT_PX / length);
  return { min: fit, max: Math.max(fit, closest) };
}

/** The slider (0–1) is logarithmic, so each step zooms by the same factor. */
export function sliderToPxPerS(value: number, range: ZoomRange): number {
  if (!(range.max > range.min)) return range.min;
  return range.min * (range.max / range.min) ** clamp(value, 0, 1);
}

export function pxPerSToSlider(pxPerS: number, range: ZoomRange): number {
  if (!(range.max > range.min) || !(pxPerS > 0)) return 0;
  return clamp(
    Math.log(pxPerS / range.min) / Math.log(range.max / range.min),
    0,
    1,
  );
}

/**
 * The starting zoom: fit, unless that leaves the trimmed range under `MIN_RANGE_PX` (a phone, or
 * a short clip in a long span), then close enough that the range fills 60% of the viewport.
 */
export function initialPxPerS(
  viewportPx: number,
  span: Span,
  trim: TrimInterval,
): number {
  const range = zoomRange(viewportPx, span);
  const trimmed = Math.max(trim.endS - trim.startS, MIN_TRIM_DURATION_S);
  if (trimmed * range.min >= MIN_RANGE_PX) return range.min;
  return clamp((viewportPx * 0.6) / trimmed, range.min, range.max);
}

/**
 * The scroll offset that puts `timeS` at `offsetPx` from the viewport's left edge, kept inside
 * the scrollable range.
 */
export function scrollToShow(
  timeS: number,
  offsetPx: number,
  view: View,
  viewportPx: number,
): number {
  const maxScroll = Math.max(0, contentWidth(view) - viewportPx);
  return clamp(timeToX(timeS, view) - offsetPx, 0, maxScroll);
}

// --- Ruler -----------------------------------------------------------------------------------

/** Label steps and their minor ticks, in seconds. */
const TICK_STEPS: readonly [major: number, minor: number][] = [
  [0.5, 0.1],
  [1, 0.25],
  [2, 0.5],
  [5, 1],
  [10, 2],
  [15, 5],
  [30, 5],
  [60, 10],
  [120, 30],
  [300, 60],
  [600, 120],
];

export interface RulerTick {
  timeS: number;
  major: boolean;
  /** VOD time, on major ticks only. */
  label: string | null;
}

/** A ruler label: `m:ss`, with tenths when the labels are under a second apart. */
export function rulerLabel(timeS: number, majorS: number): string {
  if (majorS >= 1) return formatTime(Math.round(timeS));
  const tenths = Math.round(timeS * 10);
  return `${formatTime(Math.floor(tenths / 10))}.${tenths % 10}`;
}

/** Ticks across the view: labels at least `minLabelPx` apart, minor ticks between them. */
export function rulerTicks(view: View, minLabelPx = MIN_LABEL_PX): RulerTick[] {
  if (!(view.pxPerS > 0) || !(spanLength(view) > 0)) return [];
  const [major, minor] =
    TICK_STEPS.find(([step]) => step * view.pxPerS >= minLabelPx) ??
    TICK_STEPS[TICK_STEPS.length - 1];
  const step = minor * view.pxPerS >= MIN_MINOR_PX ? minor : major;
  const first = Math.ceil(view.startS / step - EPSILON);
  const last = Math.floor(view.endS / step + EPSILON);
  const ticks: RulerTick[] = [];
  for (let k = first; k <= last; k += 1) {
    const timeS = Math.round(k * step * 1000) / 1000;
    const ratio = timeS / major;
    const isMajor = Math.abs(ratio - Math.round(ratio)) < 1e-6;
    ticks.push({
      timeS,
      major: isMajor,
      label: isMajor ? rulerLabel(timeS, major) : null,
    });
  }
  return ticks;
}

/** About how wide a ruler label is in px (11 px tabular digits), with a pixel to spare each side. */
export function rulerLabelWidth(label: string): number {
  let width = 2;
  for (const char of label) width += char >= "0" && char <= "9" ? 7 : 3.5;
  return width;
}

/**
 * The labelled ticks whose label fits wholly between `leftPx` and `rightPx` (x on the lanes, the
 * part of them in view). A label the view's edge would cut ("5" for "1:45") is left out.
 */
export function labelsInView(
  ticks: readonly RulerTick[],
  view: View,
  leftPx: number,
  rightPx: number,
): RulerTick[] {
  return ticks.filter((tick) => {
    if (tick.label === null) return false;
    const x = timeToX(tick.timeS, view);
    const half = rulerLabelWidth(tick.label) / 2;
    return x - half >= leftPx - EPSILON && x + half <= rightPx + EPSILON;
  });
}

// --- Spans -----------------------------------------------------------------------------------

/**
 * `span` cut to at most `maxS`: the `maxS` centred on the clip's middle, or the `maxS` at the end
 * of the span nearest it when the span doesn't reach that far (the rule of contract § 6.8).
 */
export function cutSpan(
  span: Span,
  clip: { start_s: number; end_s: number },
  maxS: number,
): Span {
  if (spanLength(span) <= maxS) return { ...span };
  const middle = (clip.start_s + clip.end_s) / 2;
  const startS = Math.min(
    Math.max(span.startS, middle - maxS / 2),
    span.endS - maxS,
  );
  return { startS, endS: startS + maxS };
}

/** What the editor asks the timeline for: the trim handles' reach, cut to 600 s around the clip. */
export function requestSpan(
  bounds: Pick<TrimBounds, "minStartS" | "maxEndS">,
  clip: { start_s: number; end_s: number },
): Span {
  return cutSpan(
    { startS: bounds.minStartS, endS: bounds.maxEndS },
    clip,
    MAX_REQUEST_SPAN_S,
  );
}

/**
 * The span to lay out before (or without) a timeline response: the one the server would serve,
 * the trim handles' reach cut to 180 s around the clip, or the clip plus 30 s on each side when
 * the reach isn't known yet.
 */
export function fallbackSpan(
  bounds: Pick<TrimBounds, "minStartS" | "maxEndS"> | null,
  clip: { start_s: number; end_s: number },
  durationS: number,
): Span {
  const reach = bounds
    ? { startS: bounds.minStartS, endS: bounds.maxEndS }
    : {
        startS: Math.max(0, clip.start_s - DEFAULT_MARGIN_S),
        endS: Math.min(durationS, clip.end_s + DEFAULT_MARGIN_S),
      };
  if (!(reach.endS > reach.startS)) {
    return {
      startS: clip.start_s,
      endS: Math.max(clip.end_s, clip.start_s + 1),
    };
  }
  return cutSpan(reach, clip, MAX_SERVED_SPAN_S);
}

/**
 * The export bounds inside the span on screen, so a handle never leaves the lanes. Bounds that
 * don't overlap the span are kept as they are.
 */
export function boundsWithin(bounds: TrimBounds, span: Span): TrimBounds {
  const minStartS = Math.max(bounds.minStartS, span.startS);
  const maxEndS = Math.min(bounds.maxEndS, span.endS);
  if (maxEndS - minStartS < MIN_TRIM_DURATION_S) return bounds;
  return { minStartS, maxEndS, maxDurationS: bounds.maxDurationS };
}

// --- Filmstrip -------------------------------------------------------------------------------

export interface TileSlot {
  /** The sprite tile this slot shows. */
  index: number;
  /** The slot, in px from the span's start. */
  left: number;
  width: number;
  /** Where copies of the tile sit, in px from the slot's left; one is centred on its frame. */
  copies: number[];
}

/**
 * The narrowest share of a tile a slot shows. Below it (a phone, or zoomed out on a long span)
 * the strip uses fewer tiles, so each still reads as a frame rather than a sliver.
 */
export const MIN_TILE_SHARE = 0.5;

/**
 * One slot per tile, placed by the time of the frame it shows (`frame_times_s`, contract § 6.8):
 * a slot runs from halfway to the previous tile's frame to halfway to the next one's, and the
 * first and last reach the span's edges. Times needn't be evenly spaced (a tile after a gap in
 * the video shows the next frame, past its end the last one, which then fills the tail). The tile
 * is drawn `copyWidth` wide, centred on its frame and clipped to the slot; a slot wider than that
 * (zoomed in) repeats it both ways. Where the tiles would sit closer than `MIN_TILE_SHARE` of
 * their width, only every few are used (from the first, each at least that far from the last),
 * so the strip shows fewer, wider frames.
 */
export function filmstripSlots(
  frameTimesS: readonly number[],
  view: View,
  copyWidth: number,
): TileSlot[] {
  if (frameTimesS.length === 0 || !(copyWidth > 0) || !(view.pxPerS > 0)) {
    return [];
  }
  // Out-of-order or out-of-span times can't push a slot backwards or off the lanes.
  const all: number[] = [];
  for (const raw of frameTimesS) {
    const time = Number.isFinite(raw) ? raw : view.startS;
    all.push(
      clamp(
        Math.max(time, all[all.length - 1] ?? view.startS),
        view.startS,
        view.endS,
      ),
    );
  }
  const minGapS = (copyWidth * MIN_TILE_SHARE) / view.pxPerS;
  const tiles: number[] = [];
  all.forEach((time, index) => {
    const last = tiles[tiles.length - 1];
    if (last === undefined || time - all[last] >= minGapS - EPSILON) {
      tiles.push(index);
    }
  });
  const times = tiles.map((index) => all[index]);
  const boundaries = [
    view.startS,
    ...times.slice(1).map((time, k) => (times[k] + time) / 2),
    view.endS,
  ];
  return times.map((frameS, k) => {
    const index = tiles[k];
    const left = timeToX(boundaries[k], view);
    const width = Math.max(0, timeToX(boundaries[k + 1], view) - left);
    const copies: number[] = [];
    if (width > EPSILON) {
      const anchor = timeToX(frameS, view) - left - copyWidth / 2;
      const first =
        anchor - Math.ceil((anchor + EPSILON) / copyWidth) * copyWidth;
      for (let x = first; x < width - EPSILON; x += copyWidth) {
        if (x + copyWidth > EPSILON) copies.push(Math.round(x * 100) / 100);
      }
    }
    return { index, left, width, copies };
  });
}

// --- Trimming --------------------------------------------------------------------------------

export type Edge = "start" | "end";

/** The nearest of `targets` within `thresholdS` of `timeS`, or null. */
export function snapTime(
  timeS: number,
  targets: readonly number[],
  thresholdS: number,
): number | null {
  let best: number | null = null;
  for (const target of targets) {
    const distance = Math.abs(target - timeS);
    if (
      distance <= thresholdS &&
      (best === null || distance < Math.abs(best - timeS))
    ) {
      best = target;
    }
  }
  return best;
}

/** How far each edge may go with the other one fixed (for the handles' `aria-valuemin/max`). */
export function edgeLimits(
  trim: TrimInterval,
  edge: Edge,
  bounds: TrimBounds,
): [number, number] {
  const longest = bounds.maxDurationS ?? Number.POSITIVE_INFINITY;
  if (edge === "start") {
    const low = Math.max(bounds.minStartS, trim.endS - longest);
    return [low, Math.max(low, trim.endS - MIN_TRIM_DURATION_S)];
  }
  const high = Math.min(bounds.maxEndS, trim.startS + longest);
  return [Math.min(high, trim.startS + MIN_TRIM_DURATION_S), high];
}

/** Move one edge by `deltaS`, the other fixed: `lib/trim.ts`'s nudges, to tenths, within bounds. */
export function stepEdge(
  trim: TrimInterval,
  edge: Edge,
  deltaS: number,
  bounds: TrimBounds,
): TrimInterval {
  return edge === "start"
    ? nudgeStart(trim, deltaS, bounds)
    : nudgeEnd(trim, deltaS, bounds);
}

/** Put one edge at `timeS` (to tenths), the other fixed, within bounds. */
export function moveEdgeTo(
  trim: TrimInterval,
  edge: Edge,
  timeS: number,
  bounds: TrimBounds,
): TrimInterval {
  return stepEdge(
    trim,
    edge,
    timeS - (edge === "start" ? trim.startS : trim.endS),
    bounds,
  );
}

/**
 * A dragged edge at `rawS`: snapped exactly onto a target (an original edge of the clip) within
 * `thresholdS` when that's a valid trim, else to tenths and clamped like the nudges. `trim` is the
 * trim when the drag began, so the other edge never moves.
 */
export function dragEdge(
  trim: TrimInterval,
  edge: Edge,
  rawS: number,
  bounds: TrimBounds,
  targets: readonly number[],
  thresholdS: number,
): { trim: TrimInterval; snapped: boolean } {
  const snap = snapTime(rawS, targets, thresholdS);
  if (snap !== null) {
    const next =
      edge === "start"
        ? { startS: snap, endS: trim.endS }
        : { startS: trim.startS, endS: snap };
    if (trimError(next, bounds) === null) return { trim: next, snapped: true };
  }
  return { trim: moveEdgeTo(trim, edge, rawS, bounds), snapped: false };
}

/**
 * I: start at `timeS`. Before the end that's a plain move; at or past it, the clip keeps its
 * length and moves along, so it never collapses to the minimum.
 */
export function setInAt(
  trim: TrimInterval,
  timeS: number,
  bounds: TrimBounds,
): TrimInterval {
  if (timeS <= trim.endS - MIN_TRIM_DURATION_S + EPSILON) {
    return moveEdgeTo(trim, "start", timeS, bounds);
  }
  const length = trim.endS - trim.startS;
  return clampTrim(timeS, timeS + length, bounds, "start");
}

/** O: end at `timeS`; before the start, the clip keeps its length and moves back. */
export function setOutAt(
  trim: TrimInterval,
  timeS: number,
  bounds: TrimBounds,
): TrimInterval {
  if (timeS >= trim.startS + MIN_TRIM_DURATION_S - EPSILON) {
    return moveEdgeTo(trim, "end", timeS, bounds);
  }
  const length = trim.endS - trim.startS;
  return clampTrim(timeS - length, timeS, bounds, "end");
}

// --- Readout ---------------------------------------------------------------------------------

/** Within this of the trimmed range, the playhead counts as on it (frame rounding). */
const READOUT_SLACK_S = 0.005;

export interface ClipTime {
  /** The playhead from the trimmed start, kept within the clip: 0 before it, its length after. */
  atS: number;
  lengthS: number;
  /** The playhead is outside the trimmed range, so `atS` is held at the nearer edge. */
  outside: boolean;
}

/** The toolbar's time: where the playhead is in the trimmed clip, and the clip's length. */
export function clipTime(timeS: number, trim: TrimInterval): ClipTime {
  const lengthS = Math.max(0, trim.endS - trim.startS);
  const fromStart = Number.isFinite(timeS) ? timeS - trim.startS : 0;
  return {
    atS: clamp(fromStart, 0, lengthS),
    lengthS,
    outside:
      fromStart < -READOUT_SLACK_S || fromStart > lengthS + READOUT_SLACK_S,
  };
}

/** `mm:ss.cc` (`h:mm:ss.cc` past an hour), signed, for the toolbar's time. */
export function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) ? seconds : 0;
  const centis = Math.round(Math.abs(safe) * 100);
  const sign = safe < 0 && centis > 0 ? "-" : "";
  const cs = String(centis % 100).padStart(2, "0");
  const totalS = Math.floor(centis / 100);
  const ss = String(totalS % 60).padStart(2, "0");
  const totalM = Math.floor(totalS / 60);
  const hours = Math.floor(totalM / 60);
  const mm = String(totalM % 60).padStart(2, "0");
  return hours > 0
    ? `${sign}${hours}:${mm}:${ss}.${cs}`
    : `${sign}${mm}:${ss}.${cs}`;
}

/** A VOD time for a handle's `aria-valuetext` and drag bubble: `m:ss.t`. */
export function formatEdgeTime(seconds: number): string {
  const tenths = Math.round(Math.max(0, seconds) * 10);
  return `${formatTime(Math.floor(tenths / 10))}.${tenths % 10}`;
}
