// The results screen's score and letter grades (#264, #303).
//
// The pipeline grades every moment itself (`docs/ml/scores-and-grades.md`): each candidate
// carries `display_score`, 0–100 on a fixed scale, and `grades` for Chat, Audio and Viewer
// clips, each a letter A–D (or `null` when the signal wasn't available) with one plain note.
// This module shows those as they are. The score never depends on the other moments of the
// result, and it is never a percentage or a chance.
//
// Results saved before those fields get an approximation on the same scale, from what they
// carry: Chat and Audio from the peak z-scores in `signal_strength` (#259), Viewer clips from
// `n_viewer_clips`, with the documented thresholds and weights. It is only an approximation:
// the pipeline also weighs unique chatters, chat reactions, audio events and the VOD's own clip
// volume, so analysing the VOD again gives the real grades. A result saved before
// `signal_strength` gets grades from its viewer clips only and no score.

import type {
  AnalysisWarning,
  Candidate,
  SignalGrade as ServerGrade,
} from "@/lib/api/types";

// --- The scale (the same constants as `autoclipper.models.explain`) -----------------------------

/** Each family's weight in the score; an unavailable family is left out. */
export const GRADE_WEIGHTS = {
  chat: 0.45,
  audio: 0.3,
  viewer_clips: 0.25,
} as const;

/** Chat and audio z-scores to points: 1 → 40 (C), 2 → 60 (B), 3 → 80 (A), 6 → 100. */
const Z_KNOTS = [0, 1, 2, 3, 6] as const;
const Z_POINTS = [0, 40, 60, 80, 100] as const;
/** Viewer clips to points: 0 → 25 (D), 1 → 50 (C), 2 → 60 (B), 5 → 80 (A), 10 → 100. */
const CLIP_KNOTS = [0, 1, 2, 5, 10] as const;
const CLIP_POINTS = [25, 50, 60, 80, 100] as const;

function interpolate(
  x: number,
  knots: readonly number[],
  points: readonly number[],
): number {
  if (x <= knots[0]) return points[0];
  for (let i = 1; i < knots.length; i++) {
    if (x <= knots[i]) {
      const t = (x - knots[i - 1]) / (knots[i] - knots[i - 1]);
      return points[i - 1] + t * (points[i] - points[i - 1]);
    }
  }
  return points[points.length - 1];
}

/** Points (0–100) for a chat or audio z-score, rounded to one decimal first as the server does. */
export function zPoints(z: number): number {
  return interpolate(Math.round(z * 10) / 10, Z_KNOTS, Z_POINTS);
}

/** Points (0–100) for a moment's viewer-clip count. */
export function clipPoints(count: number): number {
  return interpolate(count, CLIP_KNOTS, CLIP_POINTS);
}

/** The letter whose band holds `points`: A from 80, B from 60, C from 40, else D. */
export function gradeForPoints(points: number): "A" | "B" | "C" | "D" {
  if (points >= 80) return "A";
  if (points >= 60) return "B";
  if (points >= 40) return "C";
  return "D";
}

/** The weighted mean of the available families' points, rounded half up; null when none is. */
function scoreFromPoints(
  points: Record<GradeFamily, number | null>,
): number | null {
  let total = 0;
  let weighted = 0;
  for (const family of FAMILIES) {
    const value = points[family];
    if (value === null) continue;
    total += GRADE_WEIGHTS[family];
    weighted += GRADE_WEIGHTS[family] * value;
  }
  if (total === 0) return null;
  return Math.min(100, Math.max(0, Math.floor(weighted / total + 0.5)));
}

// --- Score --------------------------------------------------------------------------------------

/**
 * Every candidate's 0–100 score, keyed by `candidate_id`: its `display_score`, or for a result
 * saved before it, the approximation above. A candidate with neither (nothing could be graded,
 * or a result saved before `signal_strength`) has no entry. `warnings` are the result's: they
 * only matter for older results whose viewer clips couldn't be fetched.
 */
export function displayScores(
  candidates: readonly ScoredCandidate[],
  warnings: readonly Pick<AnalysisWarning, "code">[] = [],
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const candidate of candidates) {
    const score = scoreFor(candidate, warnings);
    if (score !== null) scores.set(candidate.candidate_id, score);
  }
  return scores;
}

type ScoredCandidate = Pick<Candidate, "candidate_id"> &
  Partial<
    Pick<
      Candidate,
      | "n_viewer_clips"
      | "signal_strength"
      | "display_score"
      | "grades"
      | "score"
    >
  >;

function scoreFor(
  candidate: Omit<ScoredCandidate, "candidate_id">,
  warnings: readonly Pick<AnalysisWarning, "code">[],
): number | null {
  const server = candidate.display_score;
  if (typeof server === "number" && Number.isFinite(server)) {
    return Math.round(server);
  }
  // Graded by the server without a score: nothing could be measured.
  if (candidate.grades) return null;
  // Without a chat or audio reading the old result can't be placed on the scale honestly.
  if (!candidate.signal_strength) return null;
  const estimate = estimatedGrades(candidate, warnings);
  return scoreFromPoints({
    chat: estimate.chat.points,
    audio: estimate.audio.points,
    viewer_clips: estimate.viewer_clips.points,
  });
}

export type ScoreTone = "high" | "mid" | "low";

/**
 * The score's colour, on the grade bands: 80 and up (an A's points) high (lime), 60–79 (a B's)
 * mid (yellow), below 60 (a C's or D's) low (orange), the same as `gradeTone` of those letters.
 */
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

/** A letter, or "–" when the signal wasn't available. */
export type Grade = "A" | "B" | "C" | "D" | "–";

export type GradeFamily = "chat" | "audio" | "viewer_clips";

const FAMILIES: readonly GradeFamily[] = ["chat", "audio", "viewer_clips"];

const LABEL: Record<GradeFamily, SignalGrade["label"]> = {
  chat: "Chat",
  audio: "Audio",
  viewer_clips: "Viewer clips",
};

export interface SignalGrade {
  family: GradeFamily;
  label: "Chat" | "Audio" | "Viewer clips";
  grade: Grade;
  /** One plain line saying why it got that grade, or why the signal wasn't available. */
  reason: string;
}

/** A lime, B yellow, C/D orange, "–" (not available) quiet. */
export function gradeTone(grade: Grade): ScoreTone | "none" {
  switch (grade) {
    case "A":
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

/** A chat or audio z-score's letter (A ≥ 3, B ≥ 2, C ≥ 1, else D); no reading is "–". */
export function gradeFromZ(z: number | null | undefined): Grade {
  if (z === null || z === undefined || !Number.isFinite(z)) return "–";
  return gradeForPoints(zPoints(z));
}

/** A viewer-clip count's letter: A for 5 or more, B for 2–4, C for 1, D for none. */
export function gradeFromCount(count: number): Grade {
  if (!Number.isFinite(count)) return "–";
  return gradeForPoints(clipPoints(Math.max(0, count)));
}

type GradedCandidate = Partial<
  Pick<
    Candidate,
    | "n_viewer_clips"
    | "signal_strength"
    | "grades"
    | "top_signals"
    | "signal_details"
  >
>;

/**
 * Grades for Chat, Audio and Viewer clips, in that order: the server's letters and notes, or for
 * a result saved before them, the approximation above with notes in the same plain words.
 * `warnings` are the result's; for older results they tell a family that never arrived from one
 * that wasn't measured here.
 */
export function gradesFor(
  candidate: GradedCandidate,
  warnings: readonly Pick<AnalysisWarning, "code">[] = [],
): SignalGrade[] {
  const server = candidate.grades;
  if (server) {
    return FAMILIES.map((family) => fromServer(family, server[family]));
  }
  const estimate = estimatedGrades(candidate, warnings);
  return FAMILIES.map((family) => ({
    family,
    label: LABEL[family],
    grade: estimate[family].grade ?? "–",
    reason: estimate[family].note,
  }));
}

function fromServer(
  family: GradeFamily,
  grade: ServerGrade | undefined,
): SignalGrade {
  const letter = grade?.grade;
  return {
    family,
    label: LABEL[family],
    grade:
      letter === "A" || letter === "B" || letter === "C" || letter === "D"
        ? letter
        : "–",
    reason: grade?.note?.trim() || `${LABEL[family]} wasn't graded here`,
  };
}

// --- The approximation for results saved before the grades --------------------------------------

export interface EstimatedGrade {
  grade: "A" | "B" | "C" | "D" | null;
  /** Its points on the scale; null when the signal wasn't available (left out of the score). */
  points: number | null;
  note: string;
}

const CHAT_NOTES = {
  A: "Chat was far busier than usual",
  B: "Chat was clearly busier than usual",
  C: "Chat was a little busier than usual",
} as const;
const AUDIO_NOTES = {
  A: "Much louder than usual for this stream",
  B: "Clearly louder than usual for this stream",
  C: "A little louder than usual",
} as const;
const CLIP_NOTES = {
  A: "Lots of viewers clipped this moment",
  B: "A few viewers clipped this moment",
  C: "One viewer clipped this moment",
  D: "Nobody clipped this moment",
} as const;

const UNAVAILABLE = {
  chatMissing:
    "No chat replay was available for this VOD, so the score leaves chat out",
  chatUnmeasured: "Chat wasn't measured here, so the score leaves it out",
  audioMissing:
    "No audio was available for this VOD, so the score leaves audio out",
  audioUnmeasured:
    "There's no usable audio here (muted or missing), so the score leaves it out",
  clipsMissing:
    "Twitch's viewer clips couldn't be fetched for this VOD, so the score leaves them out",
  beforeGrades: (what: string) =>
    `This result was saved before ${what} was graded; analyse it again to grade it`,
} as const;

function hasWarning(
  warnings: readonly Pick<AnalysisWarning, "code">[],
  code: string,
): boolean {
  return warnings.some((warning) => warning.code === code);
}

function zGrade(
  z: number,
  notes: { A: string; B: string; C: string },
  steady: string,
  quieter: string,
): EstimatedGrade {
  const points = zPoints(z);
  const grade = gradeForPoints(points);
  const note =
    grade === "D"
      ? Math.round(z * 10) / 10 < 0
        ? quieter
        : steady
      : notes[grade];
  return { grade, points, note };
}

/**
 * The approximate grades of a result saved before the pipeline graded its moments: the
 * documented thresholds applied to `signal_strength` and `n_viewer_clips` (counts only; the
 * pipeline also measures them against the VOD's own clip rate). Exported for `lib/reason.ts`.
 */
export function estimatedGrades(
  candidate: Partial<Pick<Candidate, "n_viewer_clips" | "signal_strength">>,
  warnings: readonly Pick<AnalysisWarning, "code">[] = [],
): Record<GradeFamily, EstimatedGrade> {
  const strength = candidate.signal_strength ?? null;
  const family = (
    z: number | null | undefined,
    missingCode: string,
    what: "chat" | "audio",
  ): EstimatedGrade => {
    const missing = hasWarning(warnings, missingCode);
    if (typeof z === "number" && Number.isFinite(z) && !missing) {
      return what === "chat"
        ? zGrade(
            z,
            CHAT_NOTES,
            "Chat stayed near its usual pace",
            "Chat was quieter than usual",
          )
        : zGrade(
            z,
            AUDIO_NOTES,
            "About as loud as usual",
            "Quieter than usual for this stream",
          );
    }
    const note = missing
      ? what === "chat"
        ? UNAVAILABLE.chatMissing
        : UNAVAILABLE.audioMissing
      : !strength
        ? UNAVAILABLE.beforeGrades(what)
        : what === "chat"
          ? UNAVAILABLE.chatUnmeasured
          : UNAVAILABLE.audioUnmeasured;
    return { grade: null, points: null, note };
  };

  const clipCount = candidate.n_viewer_clips ?? 0;
  const count = Number.isFinite(clipCount) ? Math.max(0, clipCount) : 0;
  const clips: EstimatedGrade =
    count === 0 && hasWarning(warnings, "viewer_clips_missing")
      ? { grade: null, points: null, note: UNAVAILABLE.clipsMissing }
      : (() => {
          const points = clipPoints(count);
          const grade = gradeForPoints(points);
          return { grade, points, note: CLIP_NOTES[grade] };
        })();

  return {
    chat: family(strength?.chat_z, "chat_missing", "chat"),
    audio: family(strength?.audio_z, "audio_missing", "audio"),
    viewer_clips: clips,
  };
}
