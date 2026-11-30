// Pure placement math for the scrubbable stream timeline (#189). Every position is a percentage
// on `[0, 100]` of the part of the VOD the timeline shows (the whole VOD, or the analyzed range
// it starts zoomed to), so the scrub track, the moment spans, the playhead and the time ruler
// all share one scale. Where a function takes `span`, a number is a duration (the whole VOD).

import type { Candidate } from "@/lib/api/types";

/** Clamp `value` into `[low, high]`. */
export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** A usable duration: positive and finite, else 1 s so the math never divides by zero. */
export function safeDuration(durationS: number): number {
  return Number.isFinite(durationS) && durationS > 0 ? durationS : 1;
}

/** The part of the VOD the timeline shows, in seconds from the VOD's start. */
export interface TimeWindow {
  startS: number;
  endS: number;
}

/** `span` as a usable window: a number is a duration, so the whole VOD from 0. */
export function toWindow(span: number | TimeWindow): TimeWindow {
  if (typeof span === "number") return { startS: 0, endS: safeDuration(span) };
  const startS = Number.isFinite(span.startS) ? Math.max(0, span.startS) : 0;
  const endS =
    Number.isFinite(span.endS) && span.endS > startS ? span.endS : startS + 1;
  return { startS, endS };
}

/** Position of a VOD time on the timeline, in `[0, 100]`%. */
export function pctOf(timeS: number, span: number | TimeWindow): number {
  const { startS, endS } = toWindow(span);
  return clamp(((timeS - startS) / (endS - startS)) * 100, 0, 100);
}

export interface SpanGeometry {
  /** Left edge at the moment's true `start_s`. */
  leftPct: number;
  /** True span width (`end_s - start_s`), never negative. */
  widthPct: number;
}

/** True-time placement of a moment's `[start_s, end_s)` on the timeline. */
export function spanGeometry(
  candidate: Pick<Candidate, "start_s" | "end_s">,
  span: number | TimeWindow,
): SpanGeometry {
  const leftPct = pctOf(candidate.start_s, span);
  const rightPct = clamp(pctOf(candidate.end_s, span), leftPct, 100);
  return { leftPct, widthPct: rightPct - leftPct };
}

/**
 * The window to start zoomed to for a ranged analysis (`analysis_range`, contract § 4.1): only
 * that part was ranked, so every moment is inside it. Null without a range, or for one that
 * covers nearly the whole VOD (nothing to zoom to).
 */
export function analyzedWindow(
  range: { start_s: number; end_s: number } | null | undefined,
  durationS: number,
): TimeWindow | null {
  if (!range) return null;
  const duration = safeDuration(durationS);
  const startS = clamp(range.start_s, 0, duration);
  const endS = clamp(range.end_s, 0, duration);
  if (!(endS > startS) || endS - startS >= duration * 0.98) return null;
  return { startS, endS };
}

/** Whether any of a moment's `[start_s, end_s)` is inside the window. */
export function isInWindow(
  candidate: Pick<Candidate, "start_s" | "end_s">,
  span: number | TimeWindow,
): boolean {
  const { startS, endS } = toWindow(span);
  return candidate.end_s > startS && candidate.start_s < endS;
}

/** VOD time under a pointer at `clientX` over an element spanning `rect`. */
export function timeAtClientX(
  clientX: number,
  rect: { left: number; width: number },
  span: number | TimeWindow,
): number {
  const { startS, endS } = toWindow(span);
  if (!(rect.width > 0)) return startS;
  const fraction = clamp((clientX - rect.left) / rect.width, 0, 1);
  return startS + fraction * (endS - startS);
}

/**
 * The best-ranked moment whose `[start_s, end_s)` contains `timeS`, or `null`. With `durationS`,
 * the very end of the VOD also counts as inside a moment that runs to the end, so the playhead at
 * End (or a click on the track's right edge) still finds it.
 */
export function momentAt<
  T extends Pick<Candidate, "start_s" | "end_s" | "rank">,
>(timeS: number, candidates: readonly T[], durationS?: number): T | null {
  const atEnd = durationS !== undefined && timeS >= safeDuration(durationS);
  let best: T | null = null;
  for (const candidate of candidates) {
    // Half-open `[start_s, end_s)`; a zero-length moment still matches its own start.
    const inside =
      timeS >= candidate.start_s &&
      (timeS < candidate.end_s ||
        timeS === candidate.start_s ||
        (atEnd && candidate.end_s >= timeS));
    if (inside && (best === null || candidate.rank < best.rank)) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Start time of the next (`direction` 1) or previous (`-1`) moment relative to `timeS`, or `null`
 * when there is none in that direction.
 */
export function adjacentMomentStart(
  timeS: number,
  candidates: readonly Pick<Candidate, "start_s">[],
  direction: 1 | -1,
): number | null {
  const starts = [...new Set(candidates.map((c) => c.start_s))].sort(
    (a, b) => a - b,
  );
  if (direction === 1) {
    return starts.find((start) => start > timeS + 0.5) ?? null;
  }
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    if (starts[i] < timeS - 0.5) return starts[i];
  }
  return null;
}

export interface RulerTick {
  seconds: number;
  pct: number;
}

const NICE_STEPS_S = [
  5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800,
] as const;

/** How close (in % of the track) an interior tick may come to an end label. */
const TICK_CLEARANCE_PCT = 12;

/**
 * Ruler ticks at a round step (5 s … 3 h) chosen so at most `maxTicks` intervals fit, always
 * including the window's start and end. Interior ticks that would crowd an end label are
 * dropped.
 */
export function rulerTicks(
  span: number | TimeWindow,
  maxTicks = 4,
): RulerTick[] {
  const window = toWindow(span);
  const length = window.endS - window.startS;
  const target = length / Math.max(1, maxTicks);
  const step =
    NICE_STEPS_S.find((candidate) => candidate >= target) ??
    Math.ceil(target / 3600) * 3600;
  const ticks: RulerTick[] = [{ seconds: window.startS, pct: 0 }];
  for (
    let seconds = Math.ceil(window.startS / step) * step;
    seconds < window.endS;
    seconds += step
  ) {
    const pct = pctOf(seconds, window);
    if (pct < TICK_CLEARANCE_PCT) continue;
    if (100 - pct < TICK_CLEARANCE_PCT) break;
    ticks.push({ seconds, pct });
  }
  ticks.push({ seconds: window.endS, pct: 100 });
  return ticks;
}

/**
 * Closest two rank labels may be (in % of the track) in one lane, when the track's width isn't
 * known. With it, the gap is a label's width in pixels (`RANK_LABEL_SLOT_PX`).
 */
export const RANK_LABEL_GAP_PCT = 3;

/** A rank label's width plus a little air, in pixels. */
export const RANK_LABEL_SLOT_PX = 24;

/** How many rows of rank labels fit inside the track: top, bottom, then the middle. */
export const RANK_LABEL_LANES = 3;

/**
 * A lane for each moment's rank label, so labels never cover each other: best rank first, each
 * label takes the first lane (top, bottom, middle) where every label already placed is at least
 * `gapPct` away. A label with no free lane isn't drawn (its span still is, the hover label
 * names it and the list under the track has it), so the best moments always keep theirs. Label
 * centres are compared where they're drawn, at least `edgePct` inside the track's ends.
 */
export function rankLabelLanes(
  candidates: readonly Pick<
    Candidate,
    "candidate_id" | "start_s" | "end_s" | "rank"
  >[],
  span: number | TimeWindow,
  { gapPct = RANK_LABEL_GAP_PCT, edgePct = 0 } = {},
): Map<string, number> {
  const placed: number[][] = Array.from({ length: RANK_LABEL_LANES }, () => []);
  const lanes = new Map<string, number>();
  const ordered = [...candidates].sort(
    (a, b) => a.rank - b.rank || a.candidate_id.localeCompare(b.candidate_id),
  );
  for (const candidate of ordered) {
    if (!isInWindow(candidate, span)) continue;
    const { leftPct, widthPct } = spanGeometry(candidate, span);
    const center = clamp(leftPct + widthPct / 2, edgePct, 100 - edgePct);
    const lane = placed.findIndex((centers) =>
      centers.every((other) => Math.abs(other - center) >= gapPct),
    );
    if (lane === -1) continue;
    placed[lane].push(center);
    lanes.set(candidate.candidate_id, lane);
  }
  return lanes;
}

export type PopoverPlacement = "above" | "beside-left" | "beside-right";

/**
 * Where the scrub popover goes, so it never covers content outside the timeline card (the
 * "Download all clips" row above it, say) and never sticks out of the card's sides. It sits
 * `gap` px above the track, centred on the playhead, when that fits inside the card (`inset` px
 * from its top edge). Otherwise it is clamped to the card's top and moved beside the playhead
 * (`offset` px clear of it), on the side with more room, so it overlaps the track without hiding
 * the spot being previewed. Either way its left edge is then clamped so the whole label stays
 * `inset` px inside the card's left and right edges; on a card too narrow for that it may cover
 * the playhead rather than leave the card.
 *
 * `height` should be the tallest the label can get (with a moment and a frame), not its current
 * height, so the placement doesn't flip while scrubbing on and off a moment (#238). Inputs are
 * viewport pixels; `topPx` and `leftPx` are the popover's `top` and `left` relative to the track.
 */
export function popoverPosition({
  track,
  bounds,
  width,
  height,
  cursorPct,
  gap = 8,
  inset = 8,
  offset = 12,
}: {
  track: { left: number; top: number; width: number };
  bounds: { left: number; right: number; top: number };
  width: number;
  height: number;
  cursorPct: number;
  gap?: number;
  inset?: number;
  offset?: number;
}): { topPx: number; leftPx: number; placement: PopoverPlacement } {
  const anchor = track.left + (clamp(cursorPct, 0, 100) / 100) * track.width;
  const minTop = bounds.top + inset;
  const minLeft = bounds.left + inset;
  const maxRight = bounds.right - inset;
  const above = track.top - gap - height;

  let placement: PopoverPlacement;
  let top: number;
  let left: number;
  if (above >= minTop) {
    placement = "above";
    top = above;
    left = anchor - width / 2;
  } else {
    top = minTop;
    placement =
      maxRight - anchor >= anchor - minLeft ? "beside-right" : "beside-left";
    left =
      placement === "beside-right" ? anchor + offset : anchor - offset - width;
  }
  // A label wider than the card (never the case at 320 px and up) keeps its left edge inside.
  left = clamp(left, minLeft, Math.max(minLeft, maxRight - width));
  return { topPx: top - track.top, leftPx: left - track.left, placement };
}

/**
 * Which way a floating label anchored at `pct` should extend so it stays inside the track. Only a
 * first guess before the label is measured (`popoverPosition` then clamps it to the card).
 */
export function popoverAlign(pct: number): "start" | "center" | "end" {
  if (pct < 18) return "start";
  if (pct > 82) return "end";
  return "center";
}
