// Pure data for `/how-it-works` (#354): turn one finished `AnalysisResult` into what the page
// draws. The pieces (10 s windows) and their scores come from the result's saved `window_scores`;
// the chat and loudness lines come from `activity`; the picks are the top 10 candidates.

import { normalizeSeries, quantile } from "@/components/timeline/activity";
import type { Activity, AnalysisResult, Candidate } from "@/lib/api/types";

/** The pipeline's window length and stride (`src/autoclipper/labels/windows.py`). */
export const PIECE_S = 10;
/** How many clips the app makes from a stream. */
export const TOP_K = 10;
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

/** One of the top 10 clips, with what made it stand out. */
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
}

export interface Explanation {
  durationS: number;
  /** The saved scored pieces, or `null` on results without `window_scores`. */
  pieces: Piece[] | null;
  /** How many 10-second pieces the stream was cut into. */
  pieceCount: number;
  /** The top 10 clips by rank (fewer when the result has fewer). */
  picks: ClipPick[];
  /** Chat and loudness heights in `[0, 1]` for drawing, per `activity.step_s`. */
  chat: (number | null)[] | null;
  loudness: (number | null)[] | null;
  stepS: number;
  /** Spacing the pipeline keeps between picked peaks, in seconds. */
  minGapS: number;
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

/** Top `TOP_K` candidates, by rank. */
export function topCandidates(candidates: readonly Candidate[]): Candidate[] {
  return [...candidates]
    .sort((a, b) => a.rank - b.rank || a.start_s - b.start_s)
    .slice(0, TOP_K);
}

/** Everything the page draws for one result. */
export function explain(result: AnalysisResult): Explanation {
  const durationS = finiteDuration(result.vod.duration_s);
  const pieces = savedPieces(result);
  const peakByCandidate = new Map<string, number>(
    (result.window_scores?.candidate_peaks ?? []).map((p) => [
      p.candidate_id,
      p.window_index,
    ]),
  );
  const picks: ClipPick[] = topCandidates(result.candidates).map((c) => {
    const peakIndex = peakByCandidate.get(c.candidate_id);
    const peak =
      pieces && peakIndex !== undefined ? (pieces[peakIndex] ?? null) : null;
    const { chatRatio, louderDb } = clipVsStream(
      result.activity,
      c.start_s,
      c.end_s,
    );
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
    };
  });

  const activity = result.activity ?? null;
  const stepS = activity && activity.step_s > 0 ? activity.step_s : PIECE_S;
  const chatRaw = cleanSeries(activity?.chat);
  const loudRaw = cleanSeries(activity?.loudness);

  const pieceCount =
    pieces?.length ??
    (typeof result.n_windows === "number" && result.n_windows > 0
      ? result.n_windows
      : Math.max(1, Math.round(durationS / PIECE_S)));

  return {
    durationS,
    pieces,
    pieceCount,
    picks,
    chat: chatRaw ? normalizeSeries(chatRaw, "chat") : null,
    loudness: loudRaw ? normalizeSeries(loudRaw, "loudness") : null,
    stepS,
    minGapS: result.window_scores?.min_gap_s ?? 60,
  };
}

/**
 * The stretch the example opens on: `lengthS` long, holding the top clip whole and as many other
 * top clips as possible (ties go to the better-ranked ones). Without picks, the stream's start.
 */
export function defaultStretch(
  picks: readonly ClipPick[],
  durationS: number,
  lengthS = STRETCH_S,
): Span {
  const duration = finiteDuration(durationS);
  if (duration <= lengthS) return { startS: 0, endS: duration };
  if (picks.length === 0) return { startS: 0, endS: lengthS };
  const top = picks.reduce((a, b) => (b.rank < a.rank ? b : a));
  const clamp = (start: number) =>
    Math.min(Math.max(0, start), duration - lengthS);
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
  return (
    best?.span ?? {
      startS: clamp(top.startS - 30),
      endS: clamp(top.startS - 30) + lengthS,
    }
  );
}

/** Plain words for a piece's score (a sum of two z-scores). */
export function scoreWords(score: number): string {
  if (score >= 3) return "far above normal";
  if (score >= 1) return "above normal";
  if (score > -1) return "about normal";
  return "quieter than normal";
}

/** "Chat 4× faster, louder voice": why a pick stood out, from real activity numbers. */
export function pickWhy(pick: ClipPick): string {
  const parts: string[] = [];
  if (pick.chatRatio !== null) {
    const r = pick.chatRatio;
    if (r >= 1.5) {
      parts.push(
        `chat ${r >= 10 ? Math.round(r) : Number(r.toFixed(1))}× faster`,
      );
    } else {
      parts.push("chat at its usual speed");
    }
  }
  if (pick.louderDb !== null) {
    parts.push(pick.louderDb >= 2 ? "louder voice" : "usual voice");
  }
  if (parts.length === 0) return "Stood out from the rest";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The pieces overlapping `span`. */
export function piecesIn(pieces: readonly Piece[], span: Span): Piece[] {
  return pieces.filter((p) => p.endS > span.startS && p.startS < span.endS);
}

/** Every 10-second piece start in `span` (for results without saved scores). */
export function pieceGrid(span: Span, durationS: number): Span[] {
  const out: Span[] = [];
  const first = Math.floor(span.startS / PIECE_S) * PIECE_S;
  for (let s = first; s < span.endS && s < durationS; s += PIECE_S) {
    out.push({ startS: s, endS: Math.min(s + PIECE_S, durationS) });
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

/** Deep link to a clip on the Results screen. */
export function clipHref(jobId: string, candidateId: string): string {
  return `/jobs/${encodeURIComponent(jobId)}/results?clip=${encodeURIComponent(candidateId)}`;
}
