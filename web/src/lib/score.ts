// The results screen's score and letter grades (#264, #303).
//
// The pipeline grades every moment itself (`docs/ml/scores-and-grades.md`): each candidate
// carries `display_score`, 0–100, and `grades` for Chat, Audio and Viewer clips, each a letter
// A–D (or `null` when the signal wasn't available) with one plain note. A YouTube video has no
// chat or viewer clips: its moments show Most replayed (when YouTube has that curve) and Audio
// instead (#376). This module shows those as they are. The number is never a percentage or a
// chance. What it measures, the result says (`display_score_is_model_rating`, `scoreMeaning`):
// the trained model's overall rating of the moment within its stream (#47; 100 is the stream's
// strongest moment), so it follows the rank; otherwise the grades' weighted points on a fixed
// scale, which never depend on the other moments. Either way the letters describe the signals.
//
// Results saved before those fields get an approximation on the same scale, from what they
// carry: Chat and Audio from the peak z-scores in `signal_strength` (#259), Viewer clips from
// `n_viewer_clips` measured against the VOD's clip total and length (`ClipContext`), with the
// documented thresholds and weights. It is only an approximation: the pipeline also weighs
// unique chatters, chat reactions and audio events, so analysing the VOD again gives the real
// grades. A result saved before `signal_strength` gets grades from its viewer clips only and no
// score.

import type {
  AnalysisResult,
  AnalysisWarning,
  Candidate,
  SignalGrade as ServerGrade,
} from "@/lib/api/types";
import { isYouTubeVideoId } from "@/lib/api/vod";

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
/**
 * A moment's clips over what a moment that long gets on average on its VOD ("lift") to points:
 * 1× → 40 (C), 3× → 60 (B), 10× → 80 (A), 20× → 100. The lower of these and the count's wins.
 */
const LIFT_KNOTS = [0, 1, 3, 10, 20] as const;
const LIFT_POINTS = [20, 40, 60, 80, 100] as const;

function interpolate(
  x: number,
  knots: readonly number[],
  points: readonly number[],
): number {
  if (Number.isNaN(x) || x <= knots[0]) return points[0];
  for (let i = 1; i < knots.length; i++) {
    if (x <= knots[i]) {
      const t = (x - knots[i - 1]) / (knots[i] - knots[i - 1]);
      return points[i - 1] + t * (points[i] - points[i - 1]);
    }
  }
  return points[points.length - 1];
}

/**
 * A stored z-score (`signal_strength`, 2 decimals) at the one decimal the server grades at. The
 * server rounds the raw value, so a stored value exactly halfway (2.95, −0.05) could have gone
 * either way: it is rounded down, which is never more generous than the server.
 */
export function gradedZ(z: number): number {
  const hundredths = Math.round(z * 100);
  const halfway = Math.abs(hundredths % 10) === 5;
  return Math.round((halfway ? hundredths - 1 : hundredths) / 10) / 10;
}

/** Points (0–100) for a chat or audio z-score, at the decimal the server grades at. */
export function zPoints(z: number): number {
  return interpolate(gradedZ(z), Z_KNOTS, Z_POINTS);
}

/** Points (0–100) for a moment's viewer-clip count. */
export function clipPoints(count: number): number {
  return interpolate(count, CLIP_KNOTS, CLIP_POINTS);
}

/** Points (0–100) for a moment's clip lift over its VOD's average. */
export function liftPoints(lift: number): number {
  return interpolate(lift, LIFT_KNOTS, LIFT_POINTS);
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
  return clampScore(Math.floor(weighted / total + 0.5));
}

function clampScore(score: number): number {
  return Math.min(100, Math.max(0, score));
}

// --- What the result says about its VOD ---------------------------------------------------------

/**
 * What the approximation for older results needs from the result itself, besides the
 * candidate: its warnings (a signal that never arrived), the VOD's clip total (null when the
 * clip list couldn't be fetched) and the VOD's length. Every field is optional; without the
 * total, viewer clips are graded on their count alone.
 */
export interface ClipContext {
  warnings?: readonly Pick<AnalysisWarning, "code">[];
  n_viewer_clips_total?: number | null;
  duration_s?: number;
  /** A YouTube video's result: no chat or viewer clips to grade. */
  youtube?: boolean;
}

/** The `ClipContext` of a result. */
export function clipContextOf(
  result: Pick<AnalysisResult, "warnings" | "n_viewer_clips_total"> & {
    vod: Pick<AnalysisResult["vod"], "duration_s"> &
      Partial<Pick<AnalysisResult["vod"], "video_id">>;
  },
): ClipContext {
  return {
    warnings: result.warnings,
    n_viewer_clips_total: result.n_viewer_clips_total,
    duration_s: result.vod.duration_s,
    youtube: isYouTubeVideoId(result.vod.video_id),
  };
}

type Warnings = readonly Pick<AnalysisWarning, "code">[];

/** The context from either a warnings list (the original second argument) or a `ClipContext`. */
function contextOf(context: Warnings | ClipContext | undefined): ClipContext {
  if (context === undefined) return {};
  return Array.isArray(context)
    ? { warnings: context as Warnings }
    : (context as ClipContext);
}

// --- Score --------------------------------------------------------------------------------------

/** What a result's 0–100 number is: its screen-reader name and, when it needs one, a caption. */
export interface ScoreMeaning {
  /** Read before the number ("Model rating 83 out of 100"). */
  label: string;
  /** One line shown beside the grades, or null when the number needs none. */
  caption: string | null;
}

/**
 * What the number means, as the result records it. The trained model's rating within the
 * stream (`display_score_is_model_rating`, `docs/ml/scores-and-grades.md` § 3a) isn't what the
 * letters add up to, so it says so; the grade-based score (the `chat_loudness` fallback, older
 * results) keeps the plain "Score".
 */
export function scoreMeaning(
  result:
    Pick<AnalysisResult, "display_score_is_model_rating"> | null | undefined,
): ScoreMeaning {
  if (result?.display_score_is_model_rating === true) {
    return {
      label: "Model rating",
      caption:
        "The model's overall rating: 100 is this stream's strongest moment. The letters describe the signals.",
    };
  }
  return { label: "Score", caption: null };
}

/**
 * Every candidate's 0–100 score, keyed by `candidate_id`: its `display_score` (clamped to
 * 0–100), or for a result saved before it, the approximation above. A candidate with neither
 * (nothing could be graded, or a result saved before `signal_strength`) has no entry: show no
 * score for it, never a made-up one. `context` is the result's (`clipContextOf`), or just its
 * warnings; it only matters for older results.
 */
export function displayScores(
  candidates: readonly ScoredCandidate[],
  context?: Warnings | ClipContext,
): Map<string, number> {
  const resolved = contextOf(context);
  const scores = new Map<string, number>();
  for (const candidate of candidates) {
    const score = scoreFor(candidate, resolved);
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
      | "start_s"
      | "end_s"
    >
  >;

function scoreFor(
  candidate: Omit<ScoredCandidate, "candidate_id">,
  context: ClipContext,
): number | null {
  const server = candidate.display_score;
  if (typeof server === "number" && Number.isFinite(server)) {
    return clampScore(Math.round(server));
  }
  // Graded by the server without a score: nothing could be measured.
  if (candidate.grades) return null;
  // Without a chat or audio reading the old result can't be placed on the scale honestly.
  if (!candidate.signal_strength) return null;
  const estimate = estimatedGrades(candidate, context);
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

/** A family the list can show: the three above, or YouTube's Most replayed. */
export type ShownFamily = GradeFamily | "most_replayed";

const LABEL: Record<ShownFamily, SignalGrade["label"]> = {
  chat: "Chat",
  audio: "Audio",
  viewer_clips: "Viewer clips",
  most_replayed: "Most replayed",
};

export interface SignalGrade {
  family: ShownFamily;
  label: "Chat" | "Audio" | "Viewer clips" | "Most replayed";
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
    | "start_s"
    | "end_s"
  >
>;

/**
 * Grades for Chat, Audio and Viewer clips, in that order: the server's letters and notes, or for
 * a result saved before them, the approximation above with notes in the same plain words.
 * `context` is the result's (`clipContextOf`), or just its warnings; for older results it tells
 * a family that never arrived from one that wasn't measured here, and measures viewer clips
 * against the VOD's. A YouTube video's moments show Most replayed (when graded), Chat (when a
 * chat replay was graded) and Audio only: YouTube has no viewer clips.
 */
export function gradesFor(
  candidate: GradedCandidate,
  context?: Warnings | ClipContext,
): SignalGrade[] {
  const server = candidate.grades;
  const resolved = contextOf(context);
  if (server && (resolved.youtube || server.most_replayed)) {
    const shown: ShownFamily[] = [];
    if (server.most_replayed) shown.push("most_replayed");
    // A YouTube live replay's chat, when the server graded it; videos without chat keep the
    // Most replayed + Audio display.
    if (server.chat?.grade) shown.push("chat");
    shown.push("audio");
    return shown.map((family) =>
      fromServer(family, server[family] ?? undefined),
    );
  }
  if (server) {
    return FAMILIES.map((family) => fromServer(family, server[family]));
  }
  const estimate = estimatedGrades(candidate, resolved);
  return FAMILIES.map((family) => ({
    family,
    label: LABEL[family],
    grade: estimate[family].grade ?? "–",
    reason: estimate[family].note,
  }));
}

function fromServer(
  family: ShownFamily,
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
} as const;
/** When the VOD's own clip rate, not the count, set the letter (the server's words). */
const LIFT_NOTES = {
  A: "Clipped far more than a typical moment of this stream",
  B: "Clipped more than a typical moment of this stream, which gets clipped a lot",
  C: "Clipped about as much as a typical moment of this stream, which gets clipped a lot",
  D: "Clipped less than a typical moment of this stream, which gets clipped a lot",
} as const;

const UNAVAILABLE = {
  chatMissing:
    "No chat replay was available for this VOD, so the score leaves chat out",
  chatNotDownloaded:
    "The chat replay couldn't be downloaded, so the score leaves chat out",
  chatUnmeasured: "Chat wasn't measured here, so the score leaves it out",
  audioMissing:
    "No audio was available for this VOD, so the score leaves audio out",
  audioUnmeasured:
    "There's no usable audio here (muted or missing), so the score leaves it out",
  clipsMissing:
    "Twitch's viewer clips couldn't be fetched for this VOD, so the score leaves them out",
  noClipsYet:
    "Nobody has clipped this VOD yet, so the score leaves viewer clips out",
  beforeGrades: (what: string) =>
    `This result was saved before ${what} was graded; analyse it again to grade it`,
} as const;

function hasWarning(warnings: Warnings | undefined, code: string): boolean {
  return (warnings ?? []).some((warning) => warning.code === code);
}

/**
 * Why the input behind `code` is missing (§ 3.5): `download_failed` when a download was tried and
 * failed, `no_replay` when Twitch has no chat replay. An optional, open field that older servers
 * and results don't have, so it's read defensively; null without one.
 */
function warningReason(
  warnings: Warnings | undefined,
  code: string,
): string | null {
  const warning = (warnings ?? []).find((entry) => entry.code === code);
  const reason = (warning as { reason?: unknown } | undefined)?.reason;
  return typeof reason === "string" && reason !== "" ? reason : null;
}

/** The note for a chat replay that never arrived: a failed download isn't a VOD without one. */
function chatMissingNote(warnings: Warnings | undefined): string {
  return warningReason(warnings, "chat_missing") === "download_failed"
    ? UNAVAILABLE.chatNotDownloaded
    : UNAVAILABLE.chatMissing;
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
    grade === "D" ? (gradedZ(z) < 0 ? quieter : steady) : notes[grade];
  return { grade, points, note };
}

function clipGrade(
  candidate: Pick<GradedCandidate, "n_viewer_clips" | "start_s" | "end_s">,
  context: ClipContext,
): EstimatedGrade {
  const raw = candidate.n_viewer_clips ?? 0;
  const count = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
  const total = context.n_viewer_clips_total;
  if (count === 0) {
    if (
      total === null ||
      hasWarning(context.warnings, "viewer_clips_missing")
    ) {
      return { grade: null, points: null, note: UNAVAILABLE.clipsMissing };
    }
    if (total === 0) {
      return { grade: null, points: null, note: UNAVAILABLE.noClipsYet };
    }
    const points = clipPoints(0);
    return {
      grade: gradeForPoints(points),
      points,
      note:
        total === undefined
          ? "Nobody clipped this moment"
          : "Viewers clipped other moments of this stream, but not this one",
    };
  }
  let points = clipPoints(count);
  let note: string = CLIP_NOTES[gradeForPoints(points) as "A" | "B" | "C"];
  const length = (candidate.end_s ?? 0) - (candidate.start_s ?? 0);
  const duration = context.duration_s ?? 0;
  if (typeof total === "number" && total > 0 && duration > 0 && length > 0) {
    const lift = count / ((total * length) / duration);
    const fromLift = liftPoints(lift);
    if (fromLift < points) {
      points = fromLift;
      note = LIFT_NOTES[gradeForPoints(points)];
    }
  }
  return { grade: gradeForPoints(points), points, note };
}

/**
 * The approximate grades of a result saved before the pipeline graded its moments: the
 * documented thresholds applied to `signal_strength` and to `n_viewer_clips` measured against
 * the VOD's clip total and length. Exported for `lib/reason.ts`.
 */
export function estimatedGrades(
  candidate: Partial<
    Pick<Candidate, "n_viewer_clips" | "signal_strength" | "start_s" | "end_s">
  >,
  context?: Warnings | ClipContext,
): Record<GradeFamily, EstimatedGrade> {
  const resolved = contextOf(context);
  const strength = candidate.signal_strength ?? null;
  const family = (
    z: number | null | undefined,
    missingCode: string,
    what: "chat" | "audio",
  ): EstimatedGrade => {
    const missing = hasWarning(resolved.warnings, missingCode);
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
        ? chatMissingNote(resolved.warnings)
        : UNAVAILABLE.audioMissing
      : !strength
        ? UNAVAILABLE.beforeGrades(what)
        : what === "chat"
          ? UNAVAILABLE.chatUnmeasured
          : UNAVAILABLE.audioUnmeasured;
    return { grade: null, points: null, note };
  };

  return {
    chat: family(strength?.chat_z, "chat_missing", "chat"),
    audio: family(strength?.audio_z, "audio_missing", "audio"),
    viewer_clips: clipGrade(candidate, resolved),
  };
}
