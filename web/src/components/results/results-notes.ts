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

/** A finished clip with a layout note: its rank and what its export says (§ 6.2). */
export interface FallbackClip {
  rank: number;
  export: Pick<
    Export,
    "layout" | "effective_layout" | "layout_note" | "layout_note_kind" | "parts"
  >;
}

const FACECAM_LAYOUTS = new Set(["stacked", "screenshare"]);

/** How a clip with a note was framed, as the popover groups it. */
type Framed =
  | "middle" // no facecam on screen: a crop from the middle (gameplay, or a camera shot with no game)
  | "camera_and_gameplay" // no facecam, the streamer's camera full screen part of the time
  | "whole_frame" // no facecam: `screenshare` showed the whole frame
  | "camera" // a camera fills the frame: the streamer's, or a talk video's
  | "part" // the facecam for part of the clip, the camera or the gameplay for the rest
  | "center_crop"; // an older server's "no facecam found" (no `layout_note_kind`)

/**
 * How the popover words a group of clips (`ranks`, written by `clipRanges`) framed one way.
 */
const FRAMED_MESSAGES: Record<
  Framed,
  (clips: string, many: boolean) => string
> = {
  center_crop: (clips, many) =>
    `No facecam was found in ${clips}, so ${many ? "they use" : "it uses"} a center crop.`,
  // The middle, not "the gameplay": a hand-held camera shot with no game is cropped the same way.
  middle: (clips, many) =>
    `No facecam was on screen in ${clips}, so ${many ? "they're" : "it's"} framed on the middle of the picture.`,
  camera_and_gameplay: (clips, many) =>
    `The facecam isn't on screen in ${clips}, so ${many ? "they're" : "it's"} framed on the streamer's camera and the gameplay.`,
  whole_frame: (clips, many) =>
    `No facecam was found in ${clips}, so ${many ? "they show" : "it shows"} the whole frame.`,
  camera: (clips, many) =>
    `The camera fills the screen in ${clips}, so ${many ? "they're" : "it's"} framed on the people in it.`,
  part: (clips, many) =>
    `The facecam is on screen only for part of ${clips}, so the rest of ${many ? "each" : "it"} is framed on the streamer's camera or the gameplay.`,
};

/**
 * How a clip with a note was framed, or null when its note names no framing of its own.
 * `layout_note_kind` (#313) says it when it's set; without it, an export only says a facecam
 * layout became a center crop or the whole frame.
 */
function framedAs(exp: FallbackClip["export"]): Framed | null {
  const facecamAsked = FACECAM_LAYOUTS.has(exp.layout);
  // No kind: an older server's export (the field is missing), or one saved before the kinds
  // (#313, null), or a note of another kind; a facecam layout that became a center crop or the
  // whole frame still found no facecam to show.
  if (exp.layout_note_kind == null) {
    if (facecamAsked && exp.effective_layout === "center_crop") {
      return "center_crop";
    }
    if (facecamAsked && exp.effective_layout === "fit") return "whole_frame";
    return null;
  }
  switch (exp.layout_note_kind) {
    case "no_facecam":
      if (exp.effective_layout === "fit") return "whole_frame";
      return (exp.parts ?? []).some((part) => part.kind === "full_camera")
        ? "camera_and_gameplay"
        : "middle";
    case "full_camera":
      return "camera";
    case "facecam_part":
      return "part";
    default:
      return null;
  }
}

/**
 * The warnings popover's entries for clips whose layout note says something, in plain words.
 * Clips framed the same way share one line, named outright from the export's structured fields
 * (`layout_note_kind`, #313, and `parts`): no facecam on screen, so a facecam layout is framed
 * on the middle of the picture or shows the whole frame; the streamer's camera filling the frame; the facecam
 * shown for only part of a clip. Every other case (a channel's saved facecam position, an
 * estimated one, detection that didn't work, a layout or caption style this server doesn't
 * offer any more, and kinds still to come) claims no cause of its own: clips with the same note
 * from the server share one entry, "Clips 2–10: <note>". Each clip's pop-up gives its own note.
 * A clip that shows its facecam throughout has no note, so it's never here.
 */
export function layoutFallbackMessages(
  clips: readonly FallbackClip[],
): string[] {
  const framed = new Map<Framed, number[]>();
  // The server's note, in the order first seen, with the clips that have it.
  const byNote = new Map<string, number[]>();
  for (const { rank, export: exp } of clips) {
    const how = framedAs(exp);
    if (how !== null) {
      framed.set(how, [...(framed.get(how) ?? []), rank]);
    } else {
      const note = exp.layout_note?.trim() ?? "";
      byNote.set(note, [...(byNote.get(note) ?? []), rank]);
    }
  }
  const messages: string[] = [];
  for (const how of Object.keys(FRAMED_MESSAGES) as Framed[]) {
    const ranks = framed.get(how);
    if (!ranks) continue;
    messages.push(
      FRAMED_MESSAGES[how](lower(clipRanges(ranks)), new Set(ranks).size > 1),
    );
  }
  for (const [note, ranks] of byNote) {
    messages.push(
      note
        ? `${clipRanges(ranks)}: ${note}`
        : `${clipRanges(ranks)} ${ranks.length === 1 ? "looks" : "look"} a little different from what this analysis asked for. Open ${ranks.length === 1 ? "it" : "one"} to see why.`,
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
