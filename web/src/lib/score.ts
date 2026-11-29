// The results screen's score and letter grades (#264).
//
// A candidate's `score` only compares moments within one result (api-contract.md § 4.3), so the
// screen shows it as a 0–100 number scaled within this result, from a low anchor to its best:
// p = (score − low) / (best − low), clamped to [0, 1], and the display is 50 + 49 × √p. The low
// anchor is the lower of the median and the 11th-best score (the lowest score when there are 10
// or fewer), so the top 10 always sit above it: on a big result that's the median, and a small
// one (a short range) doesn't show half its top 10 as 50. The best moment gets 99, anything at or
// below the anchor 50, and the moments in between spread out by how far above it they scored (so
// a clear winner stands apart from a close second). The square root keeps one dominant moment
// from pushing the rest of the top 10 down to the floor: on real results the top 10 then read
// roughly 99 down to the 60s or 70s.
// It is never a percentage or a chance and never labelled as one.
//
// The grades say which signal family carried a moment: Chat and Audio from the peak window
// z-scores in `signal_strength` (§ 4.2, #259), Viewer clips from `n_viewer_clips`. Results saved
// before `signal_strength` existed fall back to whether the family appears in the explanation,
// and to the result's warnings for a family that never arrived.

import type { AnalysisWarning, Candidate, SignalDetail } from "@/lib/api/types";

/** The display score's range: the low anchor (and below) gets 50, the best 99. */
export const SCORE_FLOOR = 50;
export const SCORE_SPAN = 49;

/** The median of `values` (the mean of the middle two for an even count); `NaN` when empty. */
function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The 0–100 display score for a position `p` in [0, 1] (already square-rooted, see above). */
export function scoreFromPosition(p: number): number {
  const clamped = Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0;
  return Math.round(SCORE_FLOOR + SCORE_SPAN * clamped);
}

/**
 * Every candidate's display score, keyed by `candidate_id`, scaled between the low anchor and the
 * best score of all the result's candidates (not just the top 10 on screen). Equal scores get
 * equal values. When the best equals the anchor (one moment, or a tie at the top of most of
 * them), everything at or above the anchor gets 99.
 */
export function displayScores(
  candidates: readonly Pick<Candidate, "candidate_id" | "score">[],
): Map<string, number> {
  const finite = candidates.map((c) => c.score).filter(Number.isFinite);
  const descending = [...finite].sort((a, b) => b - a);
  // The 11th-best score, or the lowest when there are 10 or fewer: the top 10 stay above it.
  const belowTop = descending[Math.min(10, descending.length - 1)];
  const mid = Math.min(median(finite), belowTop ?? Number.NaN);
  const best = finite.length > 0 ? Math.max(...finite) : Number.NaN;
  const spread = best - mid;
  return new Map(
    candidates.map((c) => {
      const score = c.score;
      let p: number;
      if (!Number.isFinite(score) || !Number.isFinite(mid)) p = 0;
      else if (spread > 0) p = (score - mid) / spread;
      else p = score >= mid ? 1 : 0;
      return [
        c.candidate_id,
        scoreFromPosition(Math.sqrt(Math.min(1, Math.max(0, p)))),
      ];
    }),
  );
}

export type ScoreTone = "high" | "mid" | "low";

/** ≥ 80 high (lime), 60–79 mid (yellow), below 60 low (orange). */
export function scoreTone(display: number): ScoreTone {
  if (display >= 80) return "high";
  if (display >= 60) return "mid";
  return "low";
}

export const SCORE_TEXT: Record<ScoreTone | "none", string> = {
  high: "text-score-high",
  mid: "text-score-mid",
  low: "text-score-low",
  none: "text-ink-tertiary",
};

// --- Grades -------------------------------------------------------------------------------------

export type Grade = "A" | "A-" | "B" | "C" | "D" | "–";

export type GradeFamily = "chat" | "audio" | "viewer_clips";

export interface SignalGrade {
  family: GradeFamily;
  label: "Chat" | "Audio" | "Viewer clips";
  grade: Grade;
  /** One line saying why: the matching `signal_details` entry when there is one. */
  reason: string;
}

/** A/A- lime, B yellow, C/D orange, "–" (nothing to grade) quiet. */
export function gradeTone(grade: Grade): ScoreTone | "none" {
  switch (grade) {
    case "A":
    case "A-":
      return "high";
    case "B":
      return "mid";
    case "C":
    case "D":
      return "low";
    default:
      return "none";
  }
}

/** Chat and audio peaks: A ≥ 3, A- ≥ 2.5, B ≥ 2, C ≥ 1, else D; no measurement is "–". */
export function gradeFromZ(z: number | null | undefined): Grade {
  if (z === null || z === undefined || !Number.isFinite(z)) return "–";
  if (z >= 3) return "A";
  if (z >= 2.5) return "A-";
  if (z >= 2) return "B";
  if (z >= 1) return "C";
  return "D";
}

/** Viewer clips: A for 3 or more, B for 2, C for 1, "–" for none. */
export function gradeFromCount(count: number): Grade {
  if (!Number.isFinite(count) || count <= 0) return "–";
  if (count >= 3) return "A";
  if (count === 2) return "B";
  return "C";
}

type GradedCandidate = Pick<
  Candidate,
  "top_signals" | "n_viewer_clips" | "signal_details" | "signal_strength"
>;

const PREFIX: Record<"chat" | "audio", string> = {
  chat: "chat_",
  audio: "audio_",
};

/** The most telling `signal_details` entry of a family: its rate or loudness line first. */
function detailFor(
  details: readonly SignalDetail[],
  family: GradeFamily,
): SignalDetail | null {
  if (family === "viewer_clips") {
    return details.find((d) => d.kind === "viewer_clips") ?? null;
  }
  const preferred = family === "chat" ? "chat_rate" : "audio_loudness";
  return (
    details.find((d) => d.kind === preferred) ??
    details.find((d) => d.kind.startsWith(PREFIX[family])) ??
    null
  );
}

/**
 * The fallback for results without `signal_strength`: A when the family is among the top two
 * signals, B when it's listed anywhere in the explanation, else "–".
 */
function gradeFromPresence(
  candidate: GradedCandidate,
  family: "chat" | "audio",
): Grade {
  const prefix = PREFIX[family];
  const details = candidate.signal_details ?? [];
  const ordered =
    candidate.top_signals.length > 0
      ? candidate.top_signals
      : details.map((d) => d.kind);
  if (ordered.slice(0, 2).some((s) => s.startsWith(prefix))) return "A";
  const listed =
    candidate.top_signals.some((s) => s.startsWith(prefix)) ||
    details.some((d) => d.kind.startsWith(prefix));
  return listed ? "B" : "–";
}

const GENERIC: Record<"chat" | "audio", Record<Grade, string>> = {
  chat: {
    A: "Chat spiked far above its usual rate",
    "A-": "Chat spiked well above its usual rate",
    B: "Chat picked up clearly",
    C: "Chat picked up a little",
    D: "Chat stayed near its usual rate",
    "–": "Chat didn't stand out here",
  },
  audio: {
    A: "Far louder than usual for this stream",
    "A-": "Much louder than usual for this stream",
    B: "Clearly louder than usual",
    C: "A little louder than usual",
    D: "About as loud as usual",
    "–": "Audio didn't stand out here",
  },
};

function familyReason(
  family: "chat" | "audio",
  grade: Grade,
  detail: SignalDetail | null,
  measured: boolean | null,
): string {
  if (measured === false) {
    return family === "chat"
      ? "No chat replay was available for this VOD"
      : "No audio was available for this VOD";
  }
  if (detail) return `${detail.label}: ${detail.detail}`;
  return GENERIC[family][grade];
}

/** The warning that says a whole signal family never arrived (api-contract.md § 3.5). */
const MISSING_WARNING: Record<"chat" | "audio", string> = {
  chat: "chat_missing",
  audio: "audio_missing",
};

/**
 * Grades for Chat, Audio and Viewer clips, in that order. `warnings` are the result's: for
 * results without `signal_strength` they tell a family that never arrived from one that was
 * there but quiet.
 */
export function gradesFor(
  candidate: GradedCandidate,
  warnings: readonly Pick<AnalysisWarning, "code">[] = [],
): SignalGrade[] {
  const details = candidate.signal_details ?? [];
  const strength = candidate.signal_strength ?? null;

  const family = (key: "chat" | "audio"): SignalGrade => {
    const z = strength
      ? key === "chat"
        ? strength.chat_z
        : strength.audio_z
      : undefined;
    // With `signal_strength`, a null z means the family never arrived (§ 4.2); without it, the
    // result's warnings say so.
    const measured = strength
      ? z !== null && z !== undefined
      : warnings.some((w) => w.code === MISSING_WARNING[key])
        ? false
        : null;
    const grade = strength
      ? gradeFromZ(z)
      : measured === false
        ? "–"
        : gradeFromPresence(candidate, key);
    return {
      family: key,
      label: key === "chat" ? "Chat" : "Audio",
      grade,
      reason: familyReason(key, grade, detailFor(details, key), measured),
    };
  };

  const clips = candidate.n_viewer_clips;
  const clipDetail = detailFor(details, "viewer_clips");
  return [
    family("chat"),
    family("audio"),
    {
      family: "viewer_clips",
      label: "Viewer clips",
      grade: gradeFromCount(clips),
      reason: clipDetail
        ? `${clipDetail.label}: ${clipDetail.detail}`
        : clips > 0
          ? `${clips} viewer ${clips === 1 ? "clip overlaps" : "clips overlap"} this moment`
          : "Nobody clipped this moment",
    },
  ];
}
