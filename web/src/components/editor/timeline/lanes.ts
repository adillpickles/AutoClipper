// Pure drawing for the timeline's data lanes (#272): the waveform as a mirrored envelope and
// the chat lane as amber areas with gaps where nothing was measured. Both are SVG paths in the
// shared 1000 × 100 viewBox (`components/timeline/activity.ts`), stretched over the span.

import {
  curvePaths,
  normalizeSeries,
  usableSeries,
  VIEW_H,
  VIEW_W,
} from "@/components/timeline/activity";

export { VIEW_H, VIEW_W };

/** The envelope's half-height at a peak of 1, leaving a hair above and below. */
const HALF_HEIGHT = VIEW_H * 0.46;
/** The quietest point still shows as a thin line. */
const MIN_HALF_HEIGHT = 0.6;
/** The chat lane's highest point, leaving the top free. */
const CHAT_TOP = 8;

function fmt(n: number): string {
  return Number(n.toFixed(2)).toString();
}

/**
 * The waveform (0–1 peaks, one per `stepS` from the span's start) as one closed, mirrored path
 * around the lane's middle: each point at the centre of its step, flat to the span's edges.
 */
export function waveformPath(
  peaks: readonly number[] | null,
  stepS: number,
  spanS: number,
): string | null {
  if (!peaks || peaks.length === 0 || !(stepS > 0) || !(spanS > 0)) {
    return null;
  }
  const middle = VIEW_H / 2;
  const x = (s: number) => (Math.min(Math.max(s, 0), spanS) / spanS) * VIEW_W;
  const half = (peak: number) =>
    Math.max(
      MIN_HALF_HEIGHT,
      Math.min(1, Math.max(0, Number.isFinite(peak) ? peak : 0)) * HALF_HEIGHT,
    );
  const placed = peaks.filter((_, i) => i * stepS < spanS);
  if (placed.length === 0) return null;
  const top: [number, number][] = [[x(0), middle - half(placed[0])]];
  placed.forEach((peak, i) => {
    const centre = (i * stepS + Math.min((i + 1) * stepS, spanS)) / 2;
    top.push([x(centre), middle - half(peak)]);
  });
  top.push([x(spanS), middle - half(placed[placed.length - 1])]);
  const upper = top
    .map(([vx, vy], i) => `${i === 0 ? "M" : "L"}${fmt(vx)} ${fmt(vy)}`)
    .join(" ");
  const lower = [...top]
    .reverse()
    .map(([vx, vy]) => `L${fmt(vx)} ${fmt(2 * middle - vy)}`)
    .join(" ");
  return `${upper} ${lower} Z`;
}

/**
 * The chat lane (messages per second per step) as one area per run of measured points, scaled
 * from 0 to the span's 98th percentile; `null` points are gaps. Empty without any chat.
 */
export function chatPaths(
  chat: readonly (number | null)[] | null,
  stepS: number,
  spanS: number,
): string[] {
  const series = usableSeries(chat);
  if (!series) return [];
  return curvePaths(normalizeSeries(series, "chat"), stepS, spanS, {
    area: true,
    top: CHAT_TOP,
  });
}
