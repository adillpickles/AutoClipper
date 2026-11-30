// Plain-words text for the results page: which clips a note is about ("Clips 2–10"), the one
// warnings entry for clips whose layout fell back, and the raw statistics a pop-up still has to
// show once its grades have said their part.

import type { Export, SignalDetail } from "@/lib/api/types";
import type { SignalGrade } from "@/lib/score";

/**
 * "Clip 3", "Clips 1 and 4", "Clips 2–10", "Clips 1, 3 and 5–7": the ranks in order, with runs
 * of three or more written as a range.
 */
export function clipRanges(ranks: readonly number[]): string {
  const sorted = [...new Set(ranks)].sort((a, b) => a - b);
  if (sorted.length === 0) return "No clips";
  const parts: string[] = [];
  let start = sorted[0];
  let previous = start;
  const close = () => {
    if (previous - start >= 2) parts.push(`${start}–${previous}`);
    else if (previous > start) parts.push(`${start}`, `${previous}`);
    else parts.push(`${start}`);
  };
  for (const rank of sorted.slice(1)) {
    if (rank === previous + 1) {
      previous = rank;
      continue;
    }
    close();
    start = rank;
    previous = rank;
  }
  close();
  const noun = sorted.length === 1 ? "Clip" : "Clips";
  const list =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `${noun} ${list}`;
}

/** A finished clip whose layout fell back: its rank and what its export says (§ 6.2). */
export interface FallbackClip {
  rank: number;
  export: Pick<Export, "layout" | "effective_layout" | "layout_note">;
}

const FACECAM_LAYOUTS = new Set(["stacked", "screenshare"]);

/**
 * The warnings popover's entries for clips that didn't render exactly as the analysis asked, in
 * plain words, one per kind of fallback: no facecam found (a center crop, or the whole frame),
 * a facecam position that was estimated, or a layout this server doesn't offer any more. Each
 * clip's own pop-up gives its full note.
 */
export function layoutFallbackMessages(
  clips: readonly FallbackClip[],
): string[] {
  const centerCrop: number[] = [];
  const wholeFrame: number[] = [];
  const estimated: number[] = [];
  const other: number[] = [];
  for (const { rank, export: exp } of clips) {
    const facecamAsked = FACECAM_LAYOUTS.has(exp.layout);
    if (facecamAsked && exp.effective_layout === "center_crop") {
      centerCrop.push(rank);
    } else if (facecamAsked && exp.effective_layout === "fit") {
      wholeFrame.push(rank);
    } else if (facecamAsked && exp.effective_layout === exp.layout) {
      estimated.push(rank);
    } else {
      other.push(rank);
    }
  }
  const messages: string[] = [];
  const they = (ranks: number[]) => (ranks.length === 1 ? "it" : "they");
  if (centerCrop.length > 0) {
    messages.push(
      `No facecam was found in ${lower(clipRanges(centerCrop))}, so ${they(centerCrop)} ${centerCrop.length === 1 ? "uses" : "use"} a center crop.`,
    );
  }
  if (wholeFrame.length > 0) {
    messages.push(
      `No facecam was found in ${lower(clipRanges(wholeFrame))}, so ${they(wholeFrame)} ${wholeFrame.length === 1 ? "shows" : "show"} the whole frame.`,
    );
  }
  if (estimated.length > 0) {
    messages.push(
      `The facecam's position was estimated in ${lower(clipRanges(estimated))}.`,
    );
  }
  if (other.length > 0) {
    messages.push(
      `${clipRanges(other)} ${other.length === 1 ? "uses" : "use"} a different layout or caption style than this analysis asked for. Open ${other.length === 1 ? "it" : "one"} to see why.`,
    );
  }
  return messages;
}

function lower(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * The raw statistics the pop-up's Details still needs: `details` minus any line a grade's note
 * already shows word for word, so nothing is on screen twice.
 */
export function detailsBeyondGrades(
  details: readonly SignalDetail[],
  grades: readonly Pick<SignalGrade, "reason">[],
): SignalDetail[] {
  const shown = new Set(grades.map((grade) => grade.reason.trim()));
  return details.filter(
    (detail) =>
      !shown.has(`${detail.label}: ${detail.detail}`.trim()) &&
      !shown.has(detail.detail.trim()),
  );
}
