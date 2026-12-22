// The automatic and explicit clip counts (contract § 3.1): the app shows and renders a number
// of clips that scales with the analyzed length, or the user's chosen 1-20. Evaluation keeps
// its own fixed top-10 metrics and never uses these counts.

import type { AnalysisResult, JobOptions } from "@/lib/api/types";
import { TOP_CLIPS } from "@/lib/top-clips";

/** Smallest explicit clip count a job may ask for. */
export const MIN_CLIP_COUNT = 1;
/** Largest clip count, explicit or automatic (also the highlights segment limit). */
export const MAX_CLIP_COUNT = 20;
/** Fewest clips the automatic count gives any analyzed range. */
export const AUTO_CLIP_COUNT_MIN = 5;
/** Most clips the automatic count gives any analyzed range. */
export const AUTO_CLIP_COUNT_MAX = 20;

/**
 * The automatic clip count for an analyzed span in seconds:
 * `clamp(floor(2 + 6 * sqrt(hours) + 0.5), 5, 20)` (mirrors `autoclipper.clip_count`).
 * Gives 5 for 15 min, 8 for 1 h, 12 for 3 h, 17 for 6 h and 20 for 10 h.
 */
export function autoClipCount(analyzedDurationS: number): number {
  const hours = analyzedDurationS / 3600;
  if (!Number.isFinite(hours) || hours <= 0) return AUTO_CLIP_COUNT_MIN;
  const raw = Math.floor(2 + 6 * Math.sqrt(hours) + 0.5);
  return Math.min(AUTO_CLIP_COUNT_MAX, Math.max(AUTO_CLIP_COUNT_MIN, raw));
}

/** `value` clamped to an integer from 1 to 20 (non-finite values become 1). */
export function clampClipCount(value: number): number {
  if (!Number.isFinite(value)) return MIN_CLIP_COUNT;
  return Math.min(MAX_CLIP_COUNT, Math.max(MIN_CLIP_COUNT, Math.round(value)));
}

/** The resolved count: the chosen integer, or the automatic count for the span. */
export function resolveClipCount(
  clipCount: number | null | undefined,
  analyzedDurationS: number,
): number {
  return clipCount == null
    ? autoClipCount(analyzedDurationS)
    : clampClipCount(clipCount);
}

/**
 * How many clips a job shows and renders: its latest chosen `clip_count`, else the result's
 * resolved count, else 10 (results saved before `clip_count` existed, fixtures and samples).
 */
export function effectiveClipCount(
  result: Pick<AnalysisResult, "clip_count"> | null | undefined,
  options?: Pick<JobOptions, "clip_count"> | null,
): number {
  const chosen = options?.clip_count;
  if (typeof chosen === "number") return clampClipCount(chosen);
  const resolved = result?.clip_count;
  if (typeof resolved === "number") return clampClipCount(resolved);
  return TOP_CLIPS;
}
