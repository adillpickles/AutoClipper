// The step-by-step math of `/how-it-works` (#354): how one 10-second piece got its score, and
// why the picks came out in their order. Every number comes from what the result saved
// (`window_scores` with its `signals`, `base_scores`, `rule_adjustments`, `clip_points`, and the
// candidates); nothing is estimated. Older results without those fields get `null` and show less.

import type { WindowScores } from "@/lib/api/types";

import type { ClipPick, Explanation, ScoredFrom } from "./how-it-works";

/** One family's numbers for one piece. `z` is `null` where the scorer counted it as 0. */
export interface SignalMath {
  value: number | null;
  z: number | null;
  /** The stream's average and spread the z was measured against. */
  mean: number;
  std: number;
}

/** How one saved piece got its score. */
export interface PieceMath {
  index: number;
  startS: number;
  endS: number;
  /** Chat messages per second, when chat arrived. */
  chat: SignalMath | null;
  /** Loudest frame RMS (0–1 full scale), when audio arrived. */
  loudness: SignalMath | null;
  /** The scorer's own score. */
  base: number;
  /** The score after the ranking rules, before viewer clips. */
  ruled: number;
  /** What viewer clips added; 0 when nobody clipped the piece. */
  clips: number;
  /** The score candidates were ranked by. */
  final: number;
  /** What the rules did to it, when they lowered it. */
  rule: { flags: string[]; factor: number; median: number } | null;
}

function at<T>(series: readonly T[] | null | undefined, i: number): T | null {
  return series && i >= 0 && i < series.length ? (series[i] ?? null) : null;
}

function family(
  values: readonly (number | null)[] | null | undefined,
  zs: readonly (number | null)[] | null | undefined,
  mean: number | null | undefined,
  std: number | null | undefined,
  i: number,
): SignalMath | null {
  if (!values || !zs || typeof mean !== "number" || typeof std !== "number")
    return null;
  return { value: at(values, i), z: at(zs, i), mean, std };
}

/** The math of saved piece `index` of `trace`, or `null` when the result didn't save it. */
export function pieceMath(
  trace: WindowScores | null,
  index: number,
  durationS: number,
): PieceMath | null {
  if (
    !trace ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= trace.scores.length
  )
    return null;
  const startS = trace.start_s + index * trace.stride_s;
  const endS = Math.min(startS + trace.window_s, durationS);
  const final = trace.scores[index];
  const base = at(trace.base_scores, index) ?? final;
  const clips = at(trace.clip_points, index) ?? 0;
  const adjustment =
    trace.rule_adjustments?.find((a) => a.window_index === index) ?? null;
  const sig = trace.signals ?? null;
  return {
    index,
    startS,
    endS,
    chat: sig
      ? family(sig.chat_rate, sig.chat_z, sig.chat_mean, sig.chat_std, index)
      : null,
    loudness: sig
      ? family(
          sig.loudness,
          sig.loudness_z,
          sig.loudness_mean,
          sig.loudness_std,
          index,
        )
      : null,
    base,
    ruled: final - clips,
    clips,
    final,
    rule:
      adjustment && typeof trace.rules_median === "number"
        ? {
            flags: adjustment.flags,
            factor: adjustment.factor,
            median: trace.rules_median,
          }
        : null,
  };
}

/** Whether a piece's math can be shown as a sum of its two signals (the shipped scorer). */
export function hasSignals(math: PieceMath | null): math is PieceMath {
  return math !== null && (math.chat !== null || math.loudness !== null);
}

/** A 0–1 full-scale RMS level in dBFS, or `null` for silence. */
export function dbOf(rms: number | null): number | null {
  return rms !== null && Number.isFinite(rms) && rms > 0
    ? 20 * Math.log10(rms)
    : null;
}

/**
 * The voice against the stream's usual level in words that can't be misread: "8 dB louder than
 * usual", "3 dB quieter than usual", "as loud as usual", or "silent". Never a negative dB value.
 */
export function louderWords(rms: number | null, usualRms: number): string {
  const here = dbOf(rms);
  if (here === null) return "silent";
  const usual = dbOf(usualRms);
  if (usual === null) return "louder than usual";
  const diff = Math.round(here - usual);
  if (diff === 0) return "as loud as usual";
  return `${Math.abs(diff)} dB ${diff > 0 ? "louder" : "quieter"} than usual`;
}

const RULE_WORDS: Record<string, string> = {
  stream_start: "near the stream’s start",
  stream_end: "near the stream’s end",
  range_start: "near the start of the analyzed part",
  range_end: "near the end of the analyzed part",
  silent_audio: "the audio was silent",
  greetings: "chat was mostly hellos or goodbyes",
  answer_spam: "chat was answering a question",
};

/** Plain words for the ranking rules behind `flags`. */
export function ruleWords(flags: readonly string[]): string {
  const words = flags.map((f) => RULE_WORDS[f] ?? f.replaceAll("_", " "));
  return words.join(" and ");
}

/** "half", "a quarter" or "N%" of its lift a lowered piece kept. */
export function factorWords(factor: number): string {
  if (Math.abs(factor - 0.5) < 1e-9) return "half";
  if (Math.abs(factor - 0.25) < 1e-9) return "a quarter";
  return `${Math.round(factor * 100)}%`;
}

/**
 * `parts` and their `total` rounded to `decimals` so the shown parts add up to the shown total:
 * each part is rounded, and the one closest to a rounding edge takes up any difference. Every
 * shown number stays within one last digit of its exact value.
 */
export function roundedSum(
  parts: readonly number[],
  total: number,
  decimals = 2,
): { parts: string[]; total: string } {
  const unit = 10 ** decimals;
  const shownTotal = Math.round(total * unit);
  const rounded = parts.map((p) => Math.round(p * unit));
  let diff = shownTotal - rounded.reduce((a, b) => a + b, 0);
  const order = parts
    .map((p, i) => ({ i, edge: p * unit - Math.round(p * unit) }))
    .sort((a, b) => Math.abs(b.edge) - Math.abs(a.edge));
  for (const { i } of order) {
    if (diff === 0) break;
    const step = Math.sign(diff);
    rounded[i] += step;
    diff -= step;
  }
  const show = (n: number) =>
    // A negative zero ("-0.00", "-0") shows as "0.00"/"0"; "-0.40" keeps its sign.
    (n / unit).toFixed(decimals).replace(/^-(0(?:\.0*)?)$/, "$1");
  return { parts: rounded.map(show), total: show(shownTotal) };
}

/** A number with `decimals` places, without a stray "-0". */
export function fixed(n: number, decimals = 2): string {
  const text = n.toFixed(decimals);
  return /^-(0(?:\.0*)?)$/.test(text) ? text.slice(1) : text;
}

/** How far from usual (in usual spreads) a reading must be to count as above or below it. */
export const LEVEL_Z = 0.25;

/** One signal's share of a piece's score, in points (its z-score). */
export interface PointPart {
  kind: "chat" | "voice";
  points: number;
  /** As shown: "+0.73", "−0.40" (a true minus); the shown parts add up to the shown total. */
  shown: string;
  /** Where its segment of the joined score bar starts and ends, in points. */
  from: number;
  to: number;
}

export interface ScorePoints {
  parts: PointPart[];
  total: number;
  shownTotal: string;
  /** The shared scale of every bar, in points: it holds 0, each part and the joined bar. */
  lo: number;
  hi: number;
}

function signed(text: string): string {
  if (text.startsWith("-")) return `−${text.slice(1)}`;
  return /^0\.0*$/.test(text) ? text : `+${text}`;
}

/**
 * A piece's score as points: each signal the scorer added (a reading with no z counts as 0),
 * end to end on one scale. Shown numbers add up to the shown total (`roundedSum`).
 */
export function scorePoints(
  math: PieceMath,
  scoredFrom: ScoredFrom,
): ScorePoints {
  const raw: { kind: "chat" | "voice"; points: number }[] = [];
  if (math.chat && scoredFrom !== "voice")
    raw.push({ kind: "chat", points: math.chat.z ?? 0 });
  if (math.loudness && scoredFrom !== "chat")
    raw.push({ kind: "voice", points: math.loudness.z ?? 0 });
  const shown = roundedSum(
    raw.map((r) => r.points),
    math.base,
  );
  let at = 0;
  let lo = 0;
  let hi = 0;
  const parts = raw.map((r, i) => {
    const from = at;
    at += r.points;
    lo = Math.min(lo, r.points, at);
    hi = Math.max(hi, r.points, at);
    return { ...r, shown: signed(shown.parts[i]), from, to: at };
  });
  lo = Math.min(lo, math.base);
  hi = Math.max(hi, math.base);
  return {
    parts,
    total: math.base,
    shownTotal: shown.total.replace(/^-/, "−"),
    lo,
    hi,
  };
}

/** A high peak that didn't become a clip, and why. */
export interface SkippedPeak {
  index: number;
  startS: number;
  /** The score it was ranked by. */
  score: number;
  /** That score had no rule lowered it (equals `score` when none did). */
  base: number;
  reason:
    | { kind: "spacing"; byRank: number | null; byStartS: number }
    | { kind: "rule"; flags: string[] };
}

/**
 * Peaks that scored at least as high as the last clip but aren't clips: dropped for sitting
 * within `min_gap_s` of a higher kept peak, or pushed below the last clip by a ranking rule.
 * Highest first, at most `limit`. Empty on results that didn't save their peaks.
 */
export function skippedPeaks(e: Explanation, limit = 3): SkippedPeak[] {
  const trace = e.trace;
  if (!trace || e.picks.length === 0) return [];
  const lowest = Math.min(...e.picks.map((p) => p.rankScore));
  if (!Number.isFinite(lowest)) return [];
  const picked = new Set(
    e.picks.map((p) => p.peakIndex).filter((i): i is number => i !== null),
  );
  const kept = new Set(trace.kept_peak_indices);
  const startOf = (i: number) => trace.start_s + i * trace.stride_s;
  const rankOf = new Map<number, number>();
  for (const p of e.picks)
    if (p.peakIndex !== null) rankOf.set(p.peakIndex, p.rank);
  const out: SkippedPeak[] = [];
  for (const i of trace.peak_indices) {
    if (picked.has(i)) continue;
    const score = trace.scores[i];
    const own = at(trace.base_scores, i);
    const base = own === null ? score : own + (at(trace.clip_points, i) ?? 0);
    if (!kept.has(i)) {
      if (score < lowest) continue;
      // Suppression visits peaks from the highest; the kept peak within the gap that beat it.
      let by: number | null = null;
      for (const k of trace.kept_peak_indices) {
        if (Math.abs(startOf(k) - startOf(i)) >= trace.min_gap_s) continue;
        if (trace.scores[k] < score) continue;
        if (by === null || trace.scores[k] > trace.scores[by]) by = k;
      }
      if (by === null) continue;
      out.push({
        index: i,
        startS: startOf(i),
        score,
        base,
        reason: {
          kind: "spacing",
          byRank: rankOf.get(by) ?? null,
          byStartS: startOf(by),
        },
      });
      continue;
    }
    const adjustment = trace.rule_adjustments?.find(
      (a) => a.window_index === i,
    );
    if (adjustment && base >= lowest && score < lowest) {
      out.push({
        index: i,
        startS: startOf(i),
        score,
        base,
        reason: { kind: "rule", flags: adjustment.flags },
      });
    }
  }
  return out
    .sort((a, b) => Math.max(b.score, b.base) - Math.max(a.score, a.base))
    .slice(0, limit);
}

/** The picks ordered by score (their rank order) with the one at `rank` marked. */
export function scoreLadder(
  picks: readonly ClipPick[],
): { rank: number; startS: number; score: number }[] {
  return [...picks]
    .sort((a, b) => a.rank - b.rank)
    .map((p) => ({ rank: p.rank, startS: p.startS, score: p.rankScore }));
}
