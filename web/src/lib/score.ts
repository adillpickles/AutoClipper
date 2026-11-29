// The results screen's score and letter grades (#264).
//
// A candidate's `score` only compares moments within one result (api-contract.md § 4.3), so the
// screen shows it as a 0–100 number relative to this result: 50 + 49 × its percentile among all
// candidates (rank 1 → 99). It is never a percentage or a chance and never labelled as one.
//
// The grades say which signal family carried a moment: Chat and Audio from the peak window
// z-scores in `signal_strength` (§ 4.2, #259), Viewer clips from `n_viewer_clips`. Results saved
// before `signal_strength` existed fall back to whether the family appears in the explanation.

import type { Candidate, SignalDetail } from "@/lib/api/types";

/** The display score's range: the lowest-ranked moment of a result gets 50, the best 99. */
export const SCORE_FLOOR = 50;
export const SCORE_SPAN = 49;

/**
 * Inclusive percentile of each score among `scores`: the share of the other scores at or below
 * it, from 0 (the lowest) to 1 (the highest). Tied scores share the higher value, so moments
 * tied for first all get 1. A single score gets 1.
 */
function percentiles(scores: readonly number[]): number[] {
  const n = scores.length;
  if (n === 0) return [];
  if (n === 1) return [1];
  const sorted = [...scores].sort((a, b) => a - b);
  return scores.map((score) => {
    // Number of scores <= score: the first index whose value is greater.
    let low = 0;
    let high = n;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (sorted[mid] <= score) low = mid + 1;
      else high = mid;
    }
    return (low - 1) / (n - 1);
  });
}

/** The 0–100 display score for a percentile `p` in [0, 1]. */
export function scoreFromPercentile(p: number): number {
  const clamped = Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0;
  return Math.round(SCORE_FLOOR + SCORE_SPAN * clamped);
}

/**
 * Every candidate's display score, keyed by `candidate_id`, from its percentile among all the
 * result's candidates (not just the top 10 on screen).
 */
export function displayScores(
  candidates: readonly Pick<Candidate, "candidate_id" | "score">[],
): Map<string, number> {
  const ps = percentiles(candidates.map((c) => c.score));
  return new Map(
    candidates.map((c, index) => [
      c.candidate_id,
      scoreFromPercentile(ps[index]),
    ]),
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

/** Grades for Chat, Audio and Viewer clips, in that order. */
export function gradesFor(candidate: GradedCandidate): SignalGrade[] {
  const details = candidate.signal_details ?? [];
  const strength = candidate.signal_strength ?? null;

  const family = (key: "chat" | "audio"): SignalGrade => {
    const z = strength
      ? key === "chat"
        ? strength.chat_z
        : strength.audio_z
      : undefined;
    const grade = strength ? gradeFromZ(z) : gradeFromPresence(candidate, key);
    // With `signal_strength`, a null z means the family never arrived (§ 4.2).
    const measured = strength ? z !== null && z !== undefined : null;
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
