// Pure data for `/how-it-works` (#354): turn one finished `AnalysisResult` into what the page
// draws. The pieces (10 s windows) and their scores come from the result's saved `window_scores`;
// the chat and loudness lines come from `activity`; the picks are the clips the app made.

import { normalizeSeries, quantile } from "@/components/timeline/activity";
import type {
  Activity,
  AnalysisResult,
  Candidate,
  CandidateSource,
  WindowScores,
} from "@/lib/api/types";
import {
  clipContextOf,
  displayScores,
  GRADE_WEIGHTS,
  gradesFor,
  type ShownFamily,
  type SignalGrade,
} from "@/lib/score";
import { effectiveClipCount } from "./clip-count";
import { modelFacts, type ModelFacts } from "./how-it-works-data";
import {
  dbOf,
  hasSignals,
  LEVEL_Z,
  pieceMath,
  type PieceMath,
} from "./how-it-works-math";

/** The pipeline's window length and stride (`src/autoclipper/labels/windows.py`). */
export const PIECE_S = 10;
/** The default zoomed stretch of the example: ten minutes. */
export const STRETCH_S = 600;

/** A stretch of the VOD in seconds, `[startS, endS)`. */
export interface Span {
  startS: number;
  endS: number;
}

/** One scored 10-second piece of the stream. */
export interface Piece {
  index: number;
  startS: number;
  endS: number;
  score: number;
}

/** One of the app's clips, with what made it stand out. */
export interface ClipPick {
  rank: number;
  candidateId: string;
  title: string;
  startS: number;
  endS: number;
  /** Where the clip's highest-scoring piece sits (its centre), else the clip's middle. */
  peakS: number;
  /** The peak piece's saved score, when the result saved its scores. */
  score: number | null;
  /** Chat speed in the clip compared with the stream's usual speed (2 = twice as fast). */
  chatRatio: number | null;
  /** How many dB the clip's loudest moment sits above the stream's usual loudness. */
  louderDb: number | null;
  /**
   * The clip's peak piece against the stream, as the result saved it (`window_scores.signals`):
   * its chat and voice z-scores. When set, `chatRatio` and `louderDb` come from that piece too.
   * `null` on older results, which compare 30-second activity bins instead.
   */
  measured: { chatZ: number | null; voiceZ: number | null } | null;
  /**
   * The clip came from a moment viewers clipped, not from a spaced-out score peak (candidate
   * source `viewer_clips`), so the minute of spacing between peaks doesn't apply to it.
   */
  fromViewers: boolean;
  /**
   * The clip sits on a score peak the result saved (`window_scores.candidate_peaks`), so the
   * pipeline kept it at least `minGapS` from the other spaced peaks. False for viewer-clip
   * moments and for older results that didn't save their peaks (their clip middles can sit
   * closer together).
   */
  spaced: boolean;
  /** The score the clips were ranked by (the candidate's own). */
  rankScore: number;
  /** The saved window (`window_scores` index) holding the clip's score, when saved. */
  peakIndex: number | null;
  source: CandidateSource;
  /** The 0 to 100 number the app shows on the clip, when it has one. */
  displayScore: number | null;
  /** The clip's letter grades, as the app shows them. */
  grades: SignalGrade[];
  /** How many viewer clips the moment has. */
  clipCount: number;
}

/**
 * What the result's scorer scored the pieces from. `most_replayed` is a YouTube video ranked by
 * how often its viewers replayed each part (#376), not by its chat or voice; `no_signals` lists
 * viewer clips in stream order when neither chat nor audio arrived.
 */
export type ScoredFrom =
  | "chat_and_voice"
  | "chat"
  | "voice"
  | "random"
  | "most_replayed"
  | "no_signals";

export interface Explanation {
  durationS: number;
  /** The saved scored pieces, or `null` on results without `window_scores`. */
  pieces: Piece[] | null;
  /** How many 10-second pieces the stream was cut into. */
  pieceCount: number;
  /** The part of the stream that was cut and scored (the whole VOD unless a range was ranked). */
  analyzed: Span;
  /** The clips the app made, by rank (fewer when the result has fewer). */
  picks: ClipPick[];
  /** Chat and loudness heights in `[0, 1]` for drawing, per `activity.step_s`. */
  chat: (number | null)[] | null;
  loudness: (number | null)[] | null;
  stepS: number;
  /** Spacing the pipeline keeps between picked peaks, in seconds. */
  minGapS: number;
  /** What the scores came from: the scorer's signals, less any the result didn't measure. */
  scoredFrom: ScoredFrom;
  /** The scores came from a trained model rather than a simple rule. */
  trainedModel: boolean;
  /** The trained model that ranked it, `null` for a simple rule. */
  model: ModelFacts | null;
  /** The 0 to 100 numbers are the model's rating within the stream, not the letters' points. */
  modelRating: boolean;
  /** The result's saved score trace, for the step-by-step math; `null` on older results. */
  trace: WindowScores | null;
}

function finiteDuration(durationS: number): number {
  return Number.isFinite(durationS) && durationS > 0 ? durationS : 1;
}

function cleanSeries(values: unknown): (number | null)[] | null {
  if (!Array.isArray(values)) return null;
  const clean = values.map((v) =>
    typeof v === "number" && Number.isFinite(v) ? v : null,
  );
  return clean.some((v) => v !== null) ? clean : null;
}

/** The saved pieces of `window_scores`, placed on the VOD. */
export function savedPieces(
  result: Pick<AnalysisResult, "window_scores" | "vod">,
): Piece[] | null {
  const ws = result.window_scores;
  if (!ws || !Array.isArray(ws.scores) || ws.scores.length === 0) return null;
  const durationS = finiteDuration(result.vod.duration_s);
  const stride = ws.stride_s > 0 ? ws.stride_s : PIECE_S;
  const length = ws.window_s > 0 ? ws.window_s : PIECE_S;
  return ws.scores.map((score, index) => {
    const startS = ws.start_s + index * stride;
    return {
      index,
      startS,
      endS: Math.min(startS + length, durationS),
      score: Number.isFinite(score) ? score : 0,
    };
  });
}

/** The values of `series` whose step overlaps `[startS, endS)`. */
function valuesIn(
  series: readonly (number | null)[],
  stepS: number,
  startS: number,
  endS: number,
): number[] {
  if (!(stepS > 0)) return [];
  const first = Math.max(0, Math.floor(startS / stepS));
  const last = Math.min(series.length - 1, Math.ceil(endS / stepS) - 1);
  const out: number[] = [];
  for (let i = first; i <= last; i += 1) {
    const v = series[i];
    if (v !== null && v !== undefined) out.push(v);
  }
  return out;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return quantile(
    [...values].sort((a, b) => a - b),
    0.5,
  );
}

/** Loudness at or below this (dBFS) is digital silence; it isn't the stream's usual level. */
const SILENCE_DBFS = -59.5;

/**
 * How a clip compares with the rest of the stream: chat speed as a multiple of the stream's
 * median, and the clip's loudest point in dB above the stream's median loudness.
 */
export function clipVsStream(
  activity: Activity | null | undefined,
  startS: number,
  endS: number,
): { chatRatio: number | null; louderDb: number | null } {
  if (!activity || !(activity.step_s > 0)) {
    return { chatRatio: null, louderDb: null };
  }
  const chat = cleanSeries(activity.chat);
  const loud = cleanSeries(activity.loudness);
  let chatRatio: number | null = null;
  if (chat) {
    const usual = median(chat.filter((v): v is number => v !== null));
    const here = valuesIn(chat, activity.step_s, startS, endS);
    if (usual !== null && usual > 0 && here.length > 0) {
      chatRatio = Math.max(...here) / usual;
    }
  }
  let louderDb: number | null = null;
  if (loud) {
    const usual = median(
      loud.filter((v): v is number => v !== null && v > SILENCE_DBFS),
    );
    const here = valuesIn(loud, activity.step_s, startS, endS);
    if (usual !== null && here.length > 0) {
      louderDb = Math.max(...here) - usual;
    }
  }
  return { chatRatio, louderDb };
}

/** A peak piece against the stream, from the numbers the result saved for it. */
function peakVsStream(math: PieceMath): {
  chatRatio: number | null;
  louderDb: number | null;
  measured: NonNullable<ClipPick["measured"]>;
} {
  const chat = math.chat;
  const chatRatio =
    chat && chat.value !== null && chat.mean > 0
      ? chat.value / chat.mean
      : null;
  const here = dbOf(math.loudness?.value ?? null);
  const usual = dbOf(math.loudness?.mean ?? null);
  return {
    chatRatio,
    louderDb: here !== null && usual !== null ? here - usual : null,
    measured: { chatZ: chat?.z ?? null, voiceZ: math.loudness?.z ?? null },
  };
}

/** The best `count` candidates, by rank. */
export function topCandidates(
  candidates: readonly Candidate[],
  count: number,
): Candidate[] {
  return [...candidates]
    .sort((a, b) => a.rank - b.rank || a.start_s - b.start_s)
    .slice(0, count);
}

/** Everything the page draws for one result, and the `clipCount` clips the app shows for it. */
export function explain(
  result: AnalysisResult,
  clipCount = effectiveClipCount(result),
): Explanation {
  const durationS = finiteDuration(result.vod.duration_s);
  const pieces = savedPieces(result);
  const peakByCandidate = new Map<string, number>(
    (result.window_scores?.candidate_peaks ?? []).map((p) => [
      p.candidate_id,
      p.window_index,
    ]),
  );
  const context = clipContextOf(result);
  const shownScores = displayScores(result.candidates, context);
  const made = topCandidates(result.candidates, clipCount);
  const picks: ClipPick[] = made.map((c) => {
    const peakIndex = peakByCandidate.get(c.candidate_id);
    const peak =
      pieces && peakIndex !== undefined ? (pieces[peakIndex] ?? null) : null;
    const math =
      peak && result.window_scores
        ? pieceMath(result.window_scores, peak.index, durationS)
        : null;
    const { chatRatio, louderDb, measured } = hasSignals(math)
      ? peakVsStream(math)
      : {
          ...clipVsStream(result.activity, c.start_s, c.end_s),
          measured: null,
        };
    return {
      rank: c.rank,
      candidateId: c.candidate_id,
      title: c.title?.trim() || `Moment ${c.rank}`,
      startS: c.start_s,
      endS: c.end_s,
      peakS: peak ? (peak.startS + peak.endS) / 2 : (c.start_s + c.end_s) / 2,
      score: peak ? peak.score : null,
      chatRatio,
      louderDb,
      measured,
      fromViewers: c.source === "viewer_clips",
      spaced: peak !== null && c.source !== "viewer_clips",
      rankScore: c.score,
      peakIndex: peak ? peak.index : null,
      source: c.source,
      displayScore: shownScores.get(c.candidate_id) ?? null,
      grades: gradesFor(c, context),
      clipCount: c.n_viewer_clips,
    };
  });

  const activity = result.activity ?? null;
  const stepS = activity && activity.step_s > 0 ? activity.step_s : PIECE_S;
  const chatRaw = cleanSeries(activity?.chat);
  const loudRaw = cleanSeries(activity?.loudness);

  const analyzed = analyzedSpan(result, pieces);
  const pieceCount =
    pieces?.length ??
    (typeof result.n_windows === "number" && result.n_windows > 0
      ? result.n_windows
      : Math.max(1, pieceGrid(analyzed, analyzed, durationS).length));

  return {
    durationS,
    pieces,
    pieceCount,
    analyzed,
    picks,
    chat: chatRaw ? normalizeSeries(chatRaw, "chat") : null,
    loudness: loudRaw ? normalizeSeries(loudRaw, "loudness") : null,
    stepS,
    minGapS: result.window_scores?.min_gap_s ?? 60,
    scoredFrom: scoredFrom(result, chatRaw !== null, loudRaw !== null),
    trainedModel: result.scorer?.kind === "trained_model",
    model:
      result.scorer?.kind === "trained_model"
        ? modelFacts(result.scorer.name)
        : null,
    modelRating: result.display_score_is_model_rating === true,
    trace: pieces ? (result.window_scores ?? null) : null,
  };
}

/**
 * What a result's scores came from. The named baselines score one signal each (`chat_spike`
 * chat, `loudness` the voice, `random` neither); the default and trained models use both. When
 * the result measured only one of them (its `activity` lacks the other), only that one counted:
 * the default degrades to the signal that arrived.
 */
export function scoredFrom(
  result: Pick<AnalysisResult, "scorer" | "activity">,
  hasChat: boolean,
  hasVoice: boolean,
): ScoredFrom {
  const name = result.scorer?.name;
  if (name === "random") return "random";
  if (name === "most_replayed") return "most_replayed";
  if (name === "no_signals") return "no_signals";
  if (name === "chat_spike") return "chat";
  if (name === "loudness") return "voice";
  if (result.activity && hasChat !== hasVoice)
    return hasChat ? "chat" : "voice";
  return "chat_and_voice";
}

/**
 * Whether a result's scores are its pieces' chat and voice points added up (the shipped rules),
 * so the points pictures explain them. Not for a trained model, random scores or YouTube's Most
 * replayed (#376), whose scores come from elsewhere.
 */
export function scoresAddUpSignals(
  e: Pick<Explanation, "trainedModel" | "scoredFrom">,
): boolean {
  return (
    !e.trainedModel &&
    e.scoredFrom !== "random" &&
    e.scoredFrom !== "most_replayed" &&
    e.scoredFrom !== "no_signals"
  );
}

/** How much one letter grade counts in the 0 to 100 number, in percent. */
export interface GradePart extends SignalGrade {
  percent: number;
}

/** The weights in `autoclipper.models.explain`; Most replayed counts like chat. */
const NUMBER_WEIGHTS: Record<ShownFamily, number> = {
  ...GRADE_WEIGHTS,
  most_replayed: 0.45,
};

/** How much each available grade counts in the number: one that's missing is left out. */
export function gradeParts(grades: readonly SignalGrade[]): GradePart[] {
  const available = grades.filter((g) => g.grade !== "–");
  const total = available.reduce((sum, g) => sum + NUMBER_WEIGHTS[g.family], 0);
  return available.map((g) => ({
    ...g,
    // One decimal, so three grades of 37.5, 37.5 and 25 still add up to 100.
    percent: Math.round((NUMBER_WEIGHTS[g.family] / total) * 1000) / 10,
  }));
}

/**
 * The stretch the example opens on: `lengthS` of the analyzed part (all of it when shorter),
 * holding the top clip whole and as many other top clips as possible (ties go to the
 * better-ranked ones). Without picks, the part's start.
 */
export function defaultStretch(
  picks: readonly ClipPick[],
  analyzed: Span,
  lengthS = STRETCH_S,
): Span {
  const lo = analyzed.startS;
  const hi = Math.max(analyzed.endS, lo + 1);
  if (hi - lo <= lengthS) return { startS: lo, endS: hi };
  if (picks.length === 0) return { startS: lo, endS: lo + lengthS };
  const top = picks.reduce((a, b) => (b.rank < a.rank ? b : a));
  const clamp = (start: number) => Math.min(Math.max(lo, start), hi - lengthS);
  // Each pick's left or right edge (with 30 s of air) is a natural place for a stretch to start.
  const starts = picks.flatMap((p) => [
    clamp(p.startS - 30),
    clamp(p.endS + 30 - lengthS),
  ]);
  starts.push(clamp((top.startS + top.endS) / 2 - lengthS / 2));
  let best: { span: Span; count: number; rankSum: number } | null = null;
  for (const startS of starts) {
    const span = { startS, endS: startS + lengthS };
    const holds = (p: ClipPick) =>
      p.startS >= span.startS && p.endS <= span.endS;
    if (!holds(top) && top.endS - top.startS < lengthS) continue;
    const inside = picks.filter(holds);
    const count = inside.length;
    const rankSum = inside.reduce((sum, p) => sum + p.rank, 0);
    if (
      best === null ||
      count > best.count ||
      (count === best.count && rankSum < best.rankSum)
    ) {
      best = { span, count, rankSum };
    }
  }
  const fallback = clamp(top.startS - 30);
  return best?.span ?? { startS: fallback, endS: fallback + lengthS };
}

/**
 * How tall a score that says what share of the stream a piece beats is drawn, 0 to 1. Those
 * scores are spread evenly, so drawn as they are every other piece would look tall: only the
 * better half gets a bar, and the best ones stand out. The order never changes.
 */
export function shareHeight(score: number, max: number): number {
  if (score <= 0.5 || max <= 0.5) return 0;
  return ((score - 0.5) / (max - 0.5)) ** 3;
}

/** "99.4%": the share of the stream's pieces a piece beats, never rounded up to 100%. */
export function shareWords(share: number): string {
  const percent = Math.floor(Math.min(Math.max(share, 0), 0.999) * 1000) / 10;
  return `${percent}%`;
}

/**
 * A score of today's model as shown: the share of the stream it beats, what viewer clips added,
 * and both together. Cut to three decimals like `shareWords`, so 0.994 and "beats 99.4%" are
 * visibly the same number, and a piece that doesn't beat everything never reads 1.00.
 */
export function shareScore(math: Pick<PieceMath, "ruled" | "clips">): {
  share: string;
  clips: string;
  total: string;
} {
  const share = Math.floor(Math.min(math.ruled, 0.999) * 1000);
  const clips = Math.round(math.clips * 1000);
  const show = (thousandths: number) => (thousandths / 1000).toFixed(3);
  return { share: show(share), clips: show(clips), total: show(share + clips) };
}

/** Plain words for a piece's score (a z-score or sum of two z-scores). */
export function scoreWords(score: number, scoredFrom?: ScoredFrom): string {
  if (score >= 3) return "far above normal";
  if (score >= 1) return "above normal";
  if (score > -1) return "about normal";
  return scoredFrom === "chat" ? "below normal" : "quieter than normal";
}

function timesText(ratio: number): string {
  return `${ratio >= 10 ? Math.round(ratio) : Number(ratio.toFixed(1))}×`;
}

/**
 * "Chat 1.5× faster, louder voice": why a pick stood out. With the saved peak piece, the same
 * numbers and levels as the clip's steps (its chat speed over the stream's average, and
 * whether each reading sits above or below usual); otherwise, from the activity bins.
 */
export function pickWhy(pick: ClipPick, scoredFrom?: ScoredFrom): string {
  const parts: string[] = pick.fromViewers ? ["viewers clipped this"] : [];
  if (scoredFrom === "most_replayed") {
    parts.push(
      Number.isFinite(pick.rankScore)
        ? `replayed ${Math.round(Math.min(1, Math.max(0, pick.rankScore)) * 100)}% as much as the top part`
        : "viewers replayed this",
    );
  } else if (scoredFrom === "random") {
    parts.push("picked at random");
  } else if (scoredFrom !== "no_signals") {
    const useChat = scoredFrom !== "voice";
    const useVoice = scoredFrom !== "chat";
    if (pick.measured) {
      const { chatZ, voiceZ } = pick.measured;
      if (useChat && chatZ !== null) {
        if (chatZ >= LEVEL_Z) {
          const r = pick.chatRatio;
          parts.push(
            r !== null && r >= 1.05
              ? `chat ${timesText(r)} faster`
              : "chat a bit faster",
          );
        } else if (chatZ <= -LEVEL_Z) {
          parts.push("chat slower than usual");
        } else {
          parts.push("chat at its usual speed");
        }
      }
      if (useVoice && voiceZ !== null) {
        parts.push(
          voiceZ >= LEVEL_Z
            ? "louder voice"
            : voiceZ <= -LEVEL_Z
              ? "quieter voice"
              : "usual voice",
        );
      }
    } else if (useChat && pick.chatRatio !== null) {
      const r = pick.chatRatio;
      if (r >= 1.5) {
        parts.push(`chat ${timesText(r)} faster`);
      } else {
        parts.push("chat at its usual speed");
      }
    }
    if (useVoice && !pick.measured && pick.louderDb !== null) {
      parts.push(pick.louderDb >= 2 ? "louder voice" : "usual voice");
    }
  }
  if (parts.length === 0) return "Stood out from the rest";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The pieces overlapping `span`. */
export function piecesIn(pieces: readonly Piece[], span: Span): Piece[] {
  return pieces.filter((p) => p.endS > span.startS && p.startS < span.endS);
}

/**
 * The part of the stream that was cut and scored: the saved pieces' extent, else the result's
 * `analysis_range`, else the whole VOD.
 */
export function analyzedSpan(
  result: Pick<AnalysisResult, "analysis_range" | "vod">,
  pieces: readonly Piece[] | null,
): Span {
  const durationS = finiteDuration(result.vod.duration_s);
  if (pieces && pieces.length > 0) {
    return { startS: pieces[0].startS, endS: pieces[pieces.length - 1].endS };
  }
  const range = result.analysis_range;
  if (range && Number.isFinite(range.start_s) && Number.isFinite(range.end_s)) {
    const startS = Math.min(Math.max(range.start_s, 0), durationS);
    const endS = Math.min(Math.max(range.end_s, startS), durationS);
    if (endS > startS) return { startS, endS };
  }
  return { startS: 0, endS: durationS };
}

/** A 10-second piece without a saved score, numbered from the analyzed part's first piece. */
export interface GridPiece {
  index: number;
  startS: number;
  endS: number;
}

/**
 * The pipeline's pieces in `span` for results without saved scores: VOD-aligned 10 s windows
 * (a last window under 5 s is dropped) lying wholly inside `analyzed`, numbered from the first
 * of them, as `analyze` cuts a ranged part.
 */
export function pieceGrid(
  span: Span,
  analyzed: Span,
  durationS: number,
): GridPiece[] {
  const out: GridPiece[] = [];
  const first = Math.max(
    0,
    Math.ceil((analyzed.startS - 1e-6) / PIECE_S) * PIECE_S,
  );
  let index = 0;
  for (let s = first; s < analyzed.endS && s < durationS; s += PIECE_S) {
    const e = Math.min(s + PIECE_S, durationS);
    if (e - s < PIECE_S / 2 || e > analyzed.endS + 1e-6) break;
    if (e > span.startS && s < span.endS)
      out.push({ index, startS: s, endS: e });
    index += 1;
  }
  return out;
}

/** Pieces sorted by score, highest first (ties to the earlier piece): the keyboard order. */
export function byScore(pieces: readonly Piece[]): Piece[] {
  return [...pieces].sort((a, b) => b.score - a.score || a.startS - b.startS);
}

/**
 * A centred rolling mean over `window` points (partial at the edges); `null` points stay `null`
 * and don't count. Used to calm the first picture's line, never for scores.
 */
export function smoothSeries(
  values: readonly (number | null)[],
  window: number,
): (number | null)[] {
  const half = Math.max(0, Math.floor(window / 2));
  if (half === 0) return [...values];
  return values.map((v, i) => {
    if (v === null) return null;
    let sum = 0;
    let n = 0;
    for (let j = i - half; j <= i + half; j += 1) {
      const w = values[j];
      if (w !== null && w !== undefined) {
        sum += w;
        n += 1;
      }
    }
    return n > 0 ? sum / n : null;
  });
}

/** x in `[0, 1000]` for VOD time `t` inside `span`. */
export function xOf(t: number, span: Span): number {
  const width = span.endS - span.startS;
  if (!(width > 0)) return 0;
  return ((t - span.startS) / width) * 1000;
}

function fmt(n: number): string {
  return Number(n.toFixed(2)).toString();
}

/**
 * An SVG path (viewBox 1000 × 100) through `heights` (0–1, one per `stepS`) inside `span`.
 * `null` heights break the line. With `area`, each run closes down to the bottom.
 */
export function seriesPath(
  heights: readonly (number | null)[],
  stepS: number,
  span: Span,
  {
    area = false,
    top = 8,
    bottom = 100,
  }: { area?: boolean; top?: number; bottom?: number } = {},
): string {
  if (!(stepS > 0)) return "";
  const y = (h: number) => bottom - h * (bottom - top);
  const first = Math.max(0, Math.floor(span.startS / stepS) - 1);
  const last = Math.min(heights.length - 1, Math.ceil(span.endS / stepS));
  const runs: string[] = [];
  let run: [number, number][] = [];
  const close = () => {
    if (run.length === 0) return;
    const line = run
      .map(([x, yy], i) => `${i === 0 ? "M" : "L"}${fmt(x)} ${fmt(yy)}`)
      .join(" ");
    runs.push(
      area
        ? `${line} L${fmt(run[run.length - 1][0])} ${bottom} L${fmt(run[0][0])} ${bottom} Z`
        : line,
    );
    run = [];
  };
  for (let i = first; i <= last; i += 1) {
    const h = heights[i];
    if (h === null || h === undefined) {
      close();
      continue;
    }
    run.push([xOf((i + 0.5) * stepS, span), y(h)]);
  }
  close();
  return runs.join(" ");
}

/**
 * Rows for markers that would overlap: greedy, left to right, each marker goes to the first
 * row whose last marker is at least `minGapPx` away. Returns one row per input, in input order.
 */
export function markerRows(
  xsPx: readonly number[],
  minGapPx: number,
): number[] {
  const order = xsPx.map((x, i) => ({ x, i })).sort((a, b) => a.x - b.x);
  const rowEnds: number[] = [];
  const rows = new Array<number>(xsPx.length).fill(0);
  for (const { x, i } of order) {
    let row = rowEnds.findIndex((end) => x - end >= minGapPx);
    if (row === -1) {
      row = rowEnds.length;
      rowEnds.push(x);
    } else {
      rowEnds[row] = x;
    }
    rows[i] = row;
  }
  return rows;
}

/** A marker as drawn: its centre in px inside the chart box. */
export interface DrawnMarker {
  rank: number;
  xPx: number;
  yPx: number;
}

/**
 * The marker under a point, by what is drawn (x and row), or `null`: the closest centre within
 * `radiusPx` on both axes. Stacked markers share x, so the row decides.
 */
export function hitMarker(
  markers: readonly DrawnMarker[],
  xPx: number,
  yPx: number,
  radiusPx = 12,
): number | null {
  let best: { rank: number; d: number } | null = null;
  for (const m of markers) {
    const dx = Math.abs(m.xPx - xPx);
    const dy = Math.abs(m.yPx - yPx);
    if (dx > radiusPx || dy > radiusPx) continue;
    const d = dx * dx + dy * dy;
    if (best === null || d < best.d) best = { rank: m.rank, d };
  }
  return best?.rank ?? null;
}

/** Deep link to a clip on the Results screen. */
export function clipHref(jobId: string, candidateId: string): string {
  return `/jobs/${encodeURIComponent(jobId)}/results?clip=${encodeURIComponent(candidateId)}`;
}
