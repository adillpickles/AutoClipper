// One way to word a render's progress (clip cards, the clip editor, the highlights dialog).
// The stage message already says what is happening ("Rendering the clip"), so it is never
// prefixed with another "Rendering…"; the step count goes on a separate, quieter line.

import type { Progress } from "@/lib/api/types";

export interface RenderProgressText {
  /** What is happening now: the stage message, or `fallback` before the first update. */
  label: string;
  /** "Step 2 of 3" when the stage position is known, otherwise `null`. */
  step: string | null;
}

/**
 * How far along a render is, 0–100: the server's estimate when it sends one (#259), else the
 * finished stages plus the current stage's share. Null before the first update.
 */
export function renderPercent(
  progress: Progress | null | undefined,
): number | null {
  if (!progress) return null;
  const overall = progress.overall_fraction;
  if (typeof overall === "number" && Number.isFinite(overall)) {
    return Math.round(Math.min(1, Math.max(0, overall)) * 100);
  }
  if (!(progress.stage_count > 0) || !(progress.stage_index > 0)) return null;
  const fraction =
    typeof progress.stage_fraction === "number" &&
    Number.isFinite(progress.stage_fraction)
      ? Math.min(1, Math.max(0, progress.stage_fraction))
      : 0;
  const done = Math.max(0, progress.stage_index - 1) + fraction;
  return Math.round(Math.min(1, done / progress.stage_count) * 100);
}

export function renderProgressText(
  progress: Progress | null | undefined,
  fallback: string,
): RenderProgressText {
  const label = progress?.message.trim() || fallback;
  const step =
    progress && progress.stage_count > 0 && progress.stage_index > 0
      ? `Step ${progress.stage_index} of ${progress.stage_count}`
      : null;
  return { label, step };
}
