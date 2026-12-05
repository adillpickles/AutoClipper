// Pure data transforms for `/how-it-works` (#354): turn a real `AnalysisResult` into the
// exact VOD-aligned 10-second window strip, true-resolution activity bins, span-scoped signal
// statistics, saved pipeline score curve (`window_scores`), clip-backed candidate markers, and
// Top 10 walkthrough view models.

import {
  CURVE_FLOOR,
  LOUDNESS_TOP,
  VIEW_H,
  VIEW_W,
  drawableActivity,
  missingStretches,
  normalizeSeries,
  seriesRuns,
  type Stretch,
} from "@/components/timeline/activity";
import {
  clamp,
  isInWindow,
  safeDuration,
  type TimeWindow,
} from "@/components/timeline/geometry";
import type {
  Activity,
  AnalysisResult,
  Candidate,
  CandidateSource,
  ClipLength,
  JobOptions,
  ScorerInfo,
  WindowScores,
} from "@/lib/api/types";
import { CLIP_LENGTHS_S } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import { PIPELINE_CONSTANTS } from "@/lib/how-it-works-data";

export type WalkthroughScope = "range" | "whole";

function overlaps(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && aEnd > bStart;
}

// --- Exact ranked range & VOD-aligned windows (matching analyze.py & windows.py) ----------------

/**
 * Resolve one exact ranking range from `result.analysis_range` or legacy `jobOptions`, clamped to
 * `[0, durationS]`. Returns `null` only when the whole VOD was ranked (from 0 through `durationS`),
 * never silently dropping an explicit range that covers >= 98% of the VOD.
 */
export function resolveRankedRange(
  result: Pick<AnalysisResult, "analysis_range"> & {
    vod: Pick<AnalysisResult["vod"], "duration_s">;
  },
  jobOptions?: Pick<JobOptions, "range_start_s" | "range_end_s"> | null,
): TimeWindow | null {
  const durationS = safeDuration(result.vod.duration_s);
  if (result.analysis_range) {
    const startS = clamp(result.analysis_range.start_s, 0, durationS);
    const endS = clamp(result.analysis_range.end_s, startS, durationS);
    if (endS > startS && (startS > 0 || endS < durationS)) {
      return { startS, endS };
    }
    return null;
  }
  const optStart = jobOptions?.range_start_s ?? null;
  const optEnd = jobOptions?.range_end_s ?? null;
  if (optStart === null && optEnd === null) return null;
  const startS = clamp(optStart ?? 0, 0, durationS);
  const endS = clamp(optEnd ?? durationS, startS, durationS);
  if (endS > startS && (startS > 0 || endS < durationS)) {
    return { startS, endS };
  }
  return null;
}

/** The active chart viewport (`span`) plus the exact ranked range (`rangeWindow`), if ranged. */
export function walkthroughSpan(
  result: Pick<AnalysisResult, "analysis_range"> & {
    vod: Pick<AnalysisResult["vod"], "duration_s">;
  },
  scope: WalkthroughScope,
  jobOptions?: Pick<JobOptions, "range_start_s" | "range_end_s"> | null,
): { span: TimeWindow; rangeWindow: TimeWindow | null; durationS: number } {
  const durationS = safeDuration(result.vod.duration_s);
  const rangeWindow = resolveRankedRange(result, jobOptions);
  const span =
    scope === "range" && rangeWindow !== null
      ? rangeWindow
      : { startS: 0, endS: durationS };
  return { span, rangeWindow, durationS };
}

export interface VodWindow {
  /** 0-based index in the whole VOD's window grid. */
  vodIndex: number;
  startS: number;
  endS: number;
}

/**
 * Exact VOD-aligned 10 s windows matching `make_windows` (`src/autoclipper/labels/windows.py`)
 * filtered wholly inside `rankedRange` (`_windows_in` in `src/autoclipper/analyze.py:862`):
 * the final tail rule (< 5 s dropped) runs on the whole VOD before range filtering, and only
 * windows with `start_s >= lo` and `end_s <= hi` enter scoring.
 */
export function vodAlignedRankedWindows(
  durationS: number,
  rankedRange: TimeWindow | null,
  windowS = PIPELINE_CONSTANTS.windowS,
  strideS = PIPELINE_CONSTANTS.strideS,
): VodWindow[] {
  const safeDur = safeDuration(durationS);
  const nStarts = Math.ceil(safeDur / strideS);
  const lo = rankedRange ? rankedRange.startS : 0;
  const hi = rankedRange ? rankedRange.endS : safeDur;
  const minTail = windowS / 2;
  const out: VodWindow[] = [];
  for (let i = 0; i < nStarts; i += 1) {
    const startS = i * strideS;
    const endS = Math.min(startS + windowS, safeDur);
    if (endS - startS < minTail) continue;
    if (startS >= lo - 1e-6 && endS <= hi + 1e-6) {
      out.push({ vodIndex: i, startS, endS });
    }
  }
  return out;
}

/**
 * Total 10 s windows scored by the pipeline, or `null` when no windows were scored
 * (`no_signals` viewer-clips-only fallback). Prefers saved `window_scores.scores.length` or
 * `result.n_windows`, else computes exact wholly-contained VOD-aligned windows.
 */
export function expectedWindowCount(
  result: Pick<
    AnalysisResult,
    "n_windows" | "analysis_range" | "window_scores" | "scorer"
  > & {
    vod: Pick<AnalysisResult["vod"], "duration_s">;
  },
  jobOptions?: Pick<JobOptions, "range_start_s" | "range_end_s"> | null,
): number | null {
  if (result.window_scores) return result.window_scores.scores.length;
  if (
    typeof result.n_windows === "number" &&
    Number.isFinite(result.n_windows) &&
    result.n_windows >= 0
  ) {
    return Math.round(result.n_windows);
  }
  if (result.scorer.name === "no_signals") return null;
  const range = resolveRankedRange(result, jobOptions);
  return vodAlignedRankedWindows(result.vod.duration_s, range).length;
}

// --- Step 1: 10-second window strip + true-resolution saved activity bins -----------------------

export interface WindowCell {
  /** 1-based VOD window number (`vodIndex + 1`). */
  windowNumber: number;
  /** 0-based index into `window_scores.scores` when saved, else null. */
  rankedIndex: number | null;
  startS: number;
  endS: number;
  /** Saved per-window rank score (from `window_scores`), or null on legacy / no_signals runs. */
  rankScore: number | null;
  /** Normalized rank score height in [0, 1] across the saved score range, or null. */
  rankScoreNorm: number | null;
  isPeak: boolean;
  isKeptPeak: boolean;
  /** True when this 10 s window overlaps the currently focused candidate. */
  inFocusCandidate: boolean;
  /** Best rank (1..10) of any top-10 candidate overlapping this window, or null. */
  topRank: number | null;
  /** True when this window overlaps a clip-backed candidate (`source !== "discovered"`). */
  overlapsClipBackedCandidate: boolean;
}

export interface ActivityBinCell {
  binIndex: number;
  /** True saved bin interval `[binStartS, binEndS)` in VOD time. */
  binStartS: number;
  binEndS: number;
  /** Visible portion clamped to `[stripStartS, stripEndS)`. */
  visibleStartS: number;
  visibleEndS: number;
  leftPct: number;
  widthPct: number;
  /** True when the saved bin extends past either edge of the zoomed strip. */
  clippedAtEdge: boolean;
  chatRate: number | null;
  loudnessDbfs: number | null;
  chatNorm: number | null;
  loudnessNorm: number | null;
  chatMissing: boolean;
  loudnessMissing: boolean;
}

export interface WindowStrip {
  stripStartS: number;
  stripEndS: number;
  totalWindows: number | null;
  hasWindowScores: boolean;
  activityStepS: number | null;
  windowsPerActivityBin: number | null;
  windows: WindowCell[];
  /** One entry per saved activity bin overlapping `[stripStartS, stripEndS)` — never repeated. */
  activityBins: ActivityBinCell[];
}

/**
 * Build a zoomed strip of up to `windowCount` (default 12 = 2 minutes) consecutive VOD-aligned
 * 10 s windows wholly inside the ranked range, plus a separate aligned array of the saved
 * `activity` bins at their true `step_s` resolution.
 */
export function buildWindowStrip(
  result: AnalysisResult,
  focusCandidate?: Candidate | null,
  windowCount = 12,
  jobOptions?: Pick<JobOptions, "range_start_s" | "range_end_s"> | null,
): WindowStrip {
  const durationS = safeDuration(result.vod.duration_s);
  const rankedRange = resolveRankedRange(result, jobOptions);
  const ws = result.window_scores ?? null;

  // Build the exact ranked window list: directly from `window_scores` when saved, else
  // VOD-aligned windows wholly inside the ranked range.
  const allWindows: Array<{
    vodIndex: number;
    rankedIndex: number | null;
    startS: number;
    endS: number;
  }> = ws
    ? ws.scores.map((_, idx) => {
        const startS = ws.start_s + idx * ws.stride_s;
        const endS = Math.min(startS + ws.window_s, durationS);
        return {
          vodIndex: Math.round(startS / ws.stride_s),
          rankedIndex: idx,
          startS,
          endS,
        };
      })
    : vodAlignedRankedWindows(durationS, rankedRange).map((w) => ({
        ...w,
        rankedIndex: null,
      }));

  const top10 = topTenCandidates(result.candidates);
  const focus = focusCandidate ?? top10[0] ?? null;

  const count = Math.min(windowCount, allWindows.length);
  let sliceStart = 0;
  if (count > 0 && allWindows.length > count) {
    const focusMidS = focus
      ? (focus.start_s + focus.end_s) / 2
      : (allWindows[0].startS + allWindows[allWindows.length - 1].endS) / 2;
    let nearest = 0;
    let bestDist = Infinity;
    for (let i = 0; i < allWindows.length; i += 1) {
      const mid = (allWindows[i].startS + allWindows[i].endS) / 2;
      const dist = Math.abs(mid - focusMidS);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = i;
      }
    }
    sliceStart = clamp(
      nearest - Math.floor(count / 2),
      0,
      allWindows.length - count,
    );
  }
  const visible = allWindows.slice(sliceStart, sliceStart + count);

  const scoreMin = ws ? Math.min(...ws.scores) : 0;
  const scoreMax = ws ? Math.max(...ws.scores) : 1;
  const scoreSpan = Math.max(1e-6, scoreMax - scoreMin);
  const peakSet = new Set(ws?.peak_indices ?? []);
  const keptSet = new Set(ws?.kept_peak_indices ?? []);

  const clipBacked = result.candidates.filter(
    (c) => c.n_viewer_clips > 0 || c.source !== "discovered",
  );

  const windows: WindowCell[] = visible.map((w) => {
    const rankScore =
      ws && w.rankedIndex !== null ? ws.scores[w.rankedIndex] : null;
    const rankScoreNorm =
      rankScore !== null
        ? clamp((rankScore - scoreMin) / scoreSpan, 0, 1)
        : null;

    let topRank: number | null = null;
    for (const c of top10) {
      if (overlaps(w.startS, w.endS, c.start_s, c.end_s)) {
        if (topRank === null || c.rank < topRank) topRank = c.rank;
      }
    }

    return {
      windowNumber: w.vodIndex + 1,
      rankedIndex: w.rankedIndex,
      startS: w.startS,
      endS: w.endS,
      rankScore,
      rankScoreNorm,
      isPeak: w.rankedIndex !== null && peakSet.has(w.rankedIndex),
      isKeptPeak: w.rankedIndex !== null && keptSet.has(w.rankedIndex),
      inFocusCandidate: focus
        ? overlaps(w.startS, w.endS, focus.start_s, focus.end_s)
        : false,
      topRank,
      overlapsClipBackedCandidate: clipBacked.some((c) =>
        overlaps(w.startS, w.endS, c.start_s, c.end_s),
      ),
    };
  });

  const stripStartS = windows.length > 0 ? windows[0].startS : 0;
  const stripEndS = windows.length > 0 ? windows[windows.length - 1].endS : 0;
  const stripSpanS = Math.max(1, stripEndS - stripStartS);

  // Build saved activity bins at their true `step_s` resolution, never duplicating coarse bins.
  const series = drawableActivity(result.activity, durationS);
  const stepS =
    result.activity && result.activity.step_s > 0
      ? result.activity.step_s
      : null;
  const chatNormSeries = series.chat
    ? normalizeSeries(series.chat, "chat")
    : null;
  const loudNormSeries = series.loudness
    ? normalizeSeries(series.loudness, "loudness")
    : null;

  const activityBins: ActivityBinCell[] = [];
  if (
    stepS !== null &&
    (series.chat || series.loudness) &&
    stripEndS > stripStartS
  ) {
    const nPoints = Math.max(
      series.chat?.length ?? 0,
      series.loudness?.length ?? 0,
    );
    const firstBin = Math.max(0, Math.floor(stripStartS / stepS));
    const lastBin = Math.min(nPoints - 1, Math.ceil(stripEndS / stepS) - 1);
    for (let bin = firstBin; bin <= lastBin; bin += 1) {
      const binStartS = bin * stepS;
      const binEndS = Math.min((bin + 1) * stepS, durationS);
      if (!overlaps(binStartS, binEndS, stripStartS, stripEndS)) continue;
      const visibleStartS = Math.max(binStartS, stripStartS);
      const visibleEndS = Math.min(binEndS, stripEndS);
      const chatRate =
        series.chat && bin < series.chat.length ? series.chat[bin] : null;
      const loudnessDbfs =
        series.loudness && bin < series.loudness.length
          ? series.loudness[bin]
          : null;
      activityBins.push({
        binIndex: bin,
        binStartS,
        binEndS,
        visibleStartS,
        visibleEndS,
        leftPct: ((visibleStartS - stripStartS) / stripSpanS) * 100,
        widthPct: ((visibleEndS - visibleStartS) / stripSpanS) * 100,
        clippedAtEdge: binStartS < stripStartS || binEndS > stripEndS,
        chatRate,
        loudnessDbfs,
        chatNorm:
          chatNormSeries && bin < chatNormSeries.length
            ? chatNormSeries[bin]
            : null,
        loudnessNorm:
          loudNormSeries && bin < loudNormSeries.length
            ? loudNormSeries[bin]
            : null,
        chatMissing: Boolean(series.chat && chatRate === null),
        loudnessMissing: Boolean(series.loudness && loudnessDbfs === null),
      });
    }
  }

  return {
    stripStartS,
    stripEndS,
    totalWindows: expectedWindowCount(result, jobOptions),
    hasWindowScores: ws !== null,
    activityStepS: stepS,
    windowsPerActivityBin:
      stepS !== null
        ? Math.max(1, Math.round(stepS / PIPELINE_CONSTANTS.windowS))
        : null,
    windows,
    activityBins,
  };
}

// --- Step 2: Span-scoped signal summary & clip-backed candidate markers -------------------------

export interface ClipBackedCandidateMarker {
  candidateId: string;
  rank: number;
  startS: number;
  endS: number;
  midS: number;
  nViewerClips: number;
  source: CandidateSource;
}

export interface ActivityBinExtreme {
  value: number;
  binStartS: number;
  binEndS: number;
}

export interface SignalStats {
  activityStepS: number | null;
  hasChat: boolean;
  hasLoudness: boolean;
  /** Busiest saved chat bin overlapping `span`, with its true `[binStartS, binEndS)`. */
  chatPeakBin: ActivityBinExtreme | null;
  /** Mean of measured chat bins overlapping `span`. */
  chatSpanMean: number | null;
  /** Loudest saved mean-RMS dBFS bin overlapping `span`. */
  loudnessPeakBin: ActivityBinExtreme | null;
  /** Quietest saved mean-RMS dBFS bin overlapping `span`. */
  loudnessMinBin: ActivityBinExtreme | null;
  /** Stretches with missing (`null`) chat data clipped strictly to `span`. */
  chatMissingStretches: Stretch[];
  chatMissingTotalS: number;
  /** Ranked candidates overlapping `span` that have viewer-clip associations (candidate spans). */
  clipBackedCandidates: ClipBackedCandidateMarker[];
  nViewerClipsTotal: number | null;
  /** Screen-reader summary strictly scoped to `span`. */
  spanSummary: string;
}

function findBinExtremesInSpan(
  values: readonly (number | null)[],
  stepS: number,
  durationS: number,
  span: TimeWindow,
): {
  max: ActivityBinExtreme | null;
  min: ActivityBinExtreme | null;
  mean: number | null;
} {
  let max: ActivityBinExtreme | null = null;
  let min: ActivityBinExtreme | null = null;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v === null) continue;
    const binStartS = i * stepS;
    const binEndS = Math.min(binStartS + stepS, durationS);
    if (!overlaps(binStartS, binEndS, span.startS, span.endS)) continue;
    sum += v;
    count += 1;
    if (max === null || v > max.value) max = { value: v, binStartS, binEndS };
    if (min === null || v < min.value) min = { value: v, binStartS, binEndS };
  }
  return { max, min, mean: count > 0 ? sum / count : null };
}

/** Summarize saved activity bins and clip-backed candidates strictly inside `span`. */
export function summarizeSignals(
  result: AnalysisResult,
  span: TimeWindow,
): SignalStats {
  const durationS = safeDuration(result.vod.duration_s);
  const series = drawableActivity(result.activity, durationS);
  const stepS =
    result.activity && result.activity.step_s > 0
      ? result.activity.step_s
      : null;

  const chatStats =
    series.chat && stepS !== null
      ? findBinExtremesInSpan(series.chat, stepS, durationS, span)
      : { max: null, min: null, mean: null };
  const loudStats =
    series.loudness && stepS !== null
      ? findBinExtremesInSpan(series.loudness, stepS, durationS, span)
      : { max: null, min: null, mean: null };

  const rawMissing =
    series.chat && stepS !== null
      ? missingStretches(series.chat, stepS, durationS)
      : [];
  const chatMissingStretches = rawMissing
    .map((s) => ({
      startS: Math.max(s.startS, span.startS),
      endS: Math.min(s.endS, span.endS),
    }))
    .filter((s) => s.endS > s.startS);
  const chatMissingTotalS = chatMissingStretches.reduce(
    (sum, s) => sum + (s.endS - s.startS),
    0,
  );

  const clipBackedCandidates: ClipBackedCandidateMarker[] = result.candidates
    .filter(
      (c) =>
        (c.n_viewer_clips > 0 || c.source !== "discovered") &&
        isInWindow(c, span),
    )
    .map((c) => ({
      candidateId: c.candidate_id,
      rank: c.rank,
      startS: c.start_s,
      endS: c.end_s,
      midS: (c.start_s + c.end_s) / 2,
      nViewerClips: c.n_viewer_clips,
      source: c.source,
    }))
    .sort((a, b) => a.startS - b.startS);

  // Build span-scoped screen-reader summary so assistive tech matches the zoomed plot.
  const parts: string[] = [];
  if (chatStats.max && stepS !== null) {
    parts.push(
      `busiest ${stepS} s chat bin is ${chatStats.max.value.toFixed(1)} messages per second (${formatTime(chatStats.max.binStartS)}–${formatTime(chatStats.max.binEndS)})`,
    );
  }
  if (loudStats.max && stepS !== null) {
    parts.push(
      `loudest ${stepS} s binned mean-RMS loudness is ${loudStats.max.value.toFixed(1)} dBFS (${formatTime(loudStats.max.binStartS)}–${formatTime(loudStats.max.binEndS)})`,
    );
  }
  let spanSummary =
    parts.length > 0
      ? `Saved activity over ${formatTime(span.startS)}–${formatTime(span.endS)}: ${parts.join("; ")}.`
      : `No saved activity curve covers ${formatTime(span.startS)}–${formatTime(span.endS)}.`;
  if (chatMissingTotalS > 0) {
    spanSummary += ` Chat data is missing for ${formatTime(chatMissingTotalS)} inside this span.`;
  }
  spanSummary +=
    clipBackedCandidates.length > 0
      ? ` ${clipBackedCandidates.length} clip-backed candidate${clipBackedCandidates.length === 1 ? "" : "s"} appear in this span.`
      : " No clip-backed candidates appear in this span.";

  return {
    activityStepS: stepS,
    hasChat: Boolean(series.chat),
    hasLoudness: Boolean(series.loudness),
    chatPeakBin: chatStats.max,
    chatSpanMean: chatStats.mean,
    loudnessPeakBin: loudStats.max,
    loudnessMinBin: loudStats.min,
    chatMissingStretches,
    chatMissingTotalS,
    clipBackedCandidates,
    nViewerClipsTotal: result.n_viewer_clips_total,
    spanSummary,
  };
}

// --- Step 3: Exact saved per-window score curve (from `result.window_scores`) -------------------

export interface SavedScorePoint {
  windowIndex: number;
  startS: number;
  endS: number;
  midS: number;
  score: number;
  smoothed: number;
  isPeak: boolean;
  isKeptPeak: boolean;
  candidateIds: string[];
}

export interface SavedScorePeak {
  windowIndex: number;
  startS: number;
  endS: number;
  midS: number;
  score: number;
  smoothed: number;
  kept: boolean;
  candidateIds: string[];
}

export interface SavedScoreCurve {
  windowS: number;
  strideS: number;
  smoothWindows: number;
  minGapS: number;
  rulesApplied: boolean;
  rankedStartS: number;
  rankedEndS: number;
  points: SavedScorePoint[];
  minScore: number;
  maxScore: number;
  peaks: SavedScorePeak[];
  rawPeakCount: number;
  keptPeakCount: number;
  suppressedPeakCount: number;
}

/**
 * Transform exact saved `result.window_scores` into chart points and peak markers without
 * recomputing or inventing any scores. Returns `null` when the result predates `window_scores`
 * or when no windows were scored (`no_signals`). Always keeps the exact ranked windows & peaks
 * even when `span` zooms out to the whole stream.
 */
export function buildSavedScoreCurve(
  windowScores: WindowScores | null | undefined,
  durationS: number,
): SavedScoreCurve | null {
  if (!windowScores || windowScores.scores.length === 0) return null;
  const safeDur = safeDuration(durationS);
  const peakSet = new Set(windowScores.peak_indices);
  const keptSet = new Set(windowScores.kept_peak_indices);
  const byWindow = new Map<number, string[]>();
  for (const cp of windowScores.candidate_peaks) {
    const list = byWindow.get(cp.window_index) ?? [];
    list.push(cp.candidate_id);
    byWindow.set(cp.window_index, list);
  }

  const points: SavedScorePoint[] = windowScores.scores.map((score, i) => {
    const startS = windowScores.start_s + i * windowScores.stride_s;
    const endS = Math.min(startS + windowScores.window_s, safeDur);
    return {
      windowIndex: i,
      startS,
      endS,
      midS: (startS + endS) / 2,
      score,
      smoothed: windowScores.smoothed[i] ?? score,
      isPeak: peakSet.has(i),
      isKeptPeak: keptSet.has(i),
      candidateIds: byWindow.get(i) ?? [],
    };
  });

  const peaks: SavedScorePeak[] = windowScores.peak_indices
    .filter((idx) => idx >= 0 && idx < points.length)
    .map((idx) => {
      const p = points[idx];
      return {
        windowIndex: idx,
        startS: p.startS,
        endS: p.endS,
        midS: p.midS,
        score: p.score,
        smoothed: p.smoothed,
        kept: keptSet.has(idx),
        candidateIds: p.candidateIds,
      };
    });

  const allVals = points.flatMap((p) => [p.score, p.smoothed]);
  const minScore = Math.min(0, ...allVals);
  const maxScore = Math.max(0.5, ...allVals);

  return {
    windowS: windowScores.window_s,
    strideS: windowScores.stride_s,
    smoothWindows: windowScores.smooth_windows,
    minGapS: windowScores.min_gap_s,
    rulesApplied: windowScores.rules_applied,
    rankedStartS: points[0].startS,
    rankedEndS: points[points.length - 1].endS,
    points,
    minScore,
    maxScore,
    peaks,
    rawPeakCount: peaks.length,
    keptPeakCount: peaks.filter((p) => p.kept).length,
    suppressedPeakCount: peaks.filter((p) => !p.kept).length,
  };
}

// --- Step 4: Top 10 candidates & highlighting ---------------------------------------------------

export interface TopTenWalkthrough {
  top10: Candidate[];
  otherCandidates: Candidate[];
  totalCandidates: number;
  minLenS: number | null;
  maxLenS: number | null;
  sourceCounts: Record<CandidateSource, number>;
}

/** Top 10 candidates sorted by ascending rank (1..10). */
export function topTenCandidates(
  candidates: readonly Candidate[],
): Candidate[] {
  return [...candidates]
    .sort((a, b) => a.rank - b.rank || a.start_s - b.start_s)
    .filter((c) => c.rank <= PIPELINE_CONSTANTS.topK)
    .slice(0, PIPELINE_CONSTANTS.topK);
}

/** Partition candidates into Top 10 + remainder with real length and source stats. */
export function buildTopTenWalkthrough(
  result: Pick<AnalysisResult, "candidates">,
): TopTenWalkthrough {
  const ordered = [...result.candidates].sort(
    (a, b) => a.rank - b.rank || a.start_s - b.start_s,
  );
  const top10 = topTenCandidates(ordered);
  const topIds = new Set(top10.map((c) => c.candidate_id));
  const otherCandidates = ordered.filter((c) => !topIds.has(c.candidate_id));

  const lengths = top10.map((c) => Math.max(0, c.end_s - c.start_s));
  const minLenS = lengths.length > 0 ? Math.min(...lengths) : null;
  const maxLenS = lengths.length > 0 ? Math.max(...lengths) : null;

  const sourceCounts: Record<CandidateSource, number> = {
    both: 0,
    discovered: 0,
    viewer_clips: 0,
  };
  for (const c of top10) {
    sourceCounts[c.source] += 1;
  }

  return {
    top10,
    otherCandidates,
    totalCandidates: ordered.length,
    minLenS,
    maxLenS,
    sourceCounts,
  };
}

/** Deep-link URL to open a specific candidate's clip pop-up on the Results screen. */
export function candidateResultsHref(
  jobId: string,
  candidateId: string,
): string {
  return `/jobs/${encodeURIComponent(jobId)}/results?clip=${encodeURIComponent(candidateId)}`;
}

/** Human-readable clip-length label from a job's saved `clip_length` option. */
export function clipLengthLabel(clipLength: ClipLength | null | undefined): {
  label: string;
  boundsS: [number, number];
  isKnown: boolean;
} {
  if (clipLength && clipLength in CLIP_LENGTHS_S) {
    const boundsS = CLIP_LENGTHS_S[clipLength];
    const names: Record<ClipLength, string> = {
      auto: "Auto",
      short: "Short",
      medium: "Medium",
      long: "Long",
    };
    return {
      label: `${names[clipLength]} (${boundsS[0]}–${boundsS[1]} s)`,
      boundsS,
      isKnown: true,
    };
  }
  return {
    label: "Auto default (20–45 s)",
    boundsS: CLIP_LENGTHS_S.auto,
    isKnown: false,
  };
}

export interface ScorerDisplayInfo {
  label: string;
  badgeText: string;
  badgeTone: "neutral" | "accent" | "signal";
  detail: string;
  isMock: boolean;
  isNoSignals: boolean;
  isDefaultComposite: boolean;
}

/** Honest description of an `AnalysisResult.scorer`, covering mock, single-family and no-signals paths. */
export function scorerDisplayInfo(
  scorer: ScorerInfo,
  rulesApplied?: boolean | null,
): ScorerDisplayInfo {
  if (scorer.kind === "mock" || scorer.name === "mock") {
    return {
      label: "Mock fixture",
      badgeText: "Fixture data",
      badgeTone: "neutral",
      detail:
        "Synthetic fixture data from browser mock mode (not a live VOD analysis). Real analyses use the app default scorer below.",
      isMock: true,
      isNoSignals: false,
      isDefaultComposite: false,
    };
  }
  if (scorer.name === "no_signals") {
    return {
      label: "Viewer clips only (no_signals)",
      badgeText: "No signals",
      badgeTone: "signal",
      detail:
        "Neither chat nor audio was available for this run, so no 10-second windows were scored and no peak picking ran. Twitch viewer-clip moments are returned in stream order with rank score 0.",
      isMock: false,
      isNoSignals: true,
      isDefaultComposite: false,
    };
  }
  if (scorer.name === "chat_loudness") {
    const rulesNote =
      rulesApplied === false
        ? " (plain baseline, #192 ranking rules off)"
        : " plus configurable #192 ranking rules";
    return {
      label: "Chat + loudness (chat_loudness)",
      badgeText: "Run scorer",
      badgeTone: "signal",
      detail: `This run used the app's default composite scorer: chat_msg_rate_z + audio_rms_max_z${rulesNote}.`,
      isMock: false,
      isNoSignals: false,
      isDefaultComposite: true,
    };
  }
  if (scorer.name === "chat_spike") {
    return {
      label: "Chat spike (chat_spike)",
      badgeText: "Single-family scorer",
      badgeTone: "signal",
      detail:
        "This run scored windows from chat_msg_rate_z only (either selected explicitly or degraded from chat_loudness because audio was unavailable).",
      isMock: false,
      isNoSignals: false,
      isDefaultComposite: false,
    };
  }
  if (scorer.name === "loudness") {
    return {
      label: "Loudness (loudness)",
      badgeText: "Single-family scorer",
      badgeTone: "signal",
      detail:
        "This run scored windows from audio_rms_max_z only (either selected explicitly or degraded from chat_loudness because chat was unavailable).",
      isMock: false,
      isNoSignals: false,
      isDefaultComposite: false,
    };
  }
  if (scorer.kind === "trained_model") {
    return {
      label: scorer.run_id
        ? `Trained model: ${scorer.name} (${scorer.run_id})`
        : `Trained model: ${scorer.name}`,
      badgeText: "Trained model",
      badgeTone: "accent",
      detail:
        "This run scored every 10-second window with raw log-odds from a trained model artifact (without #192 heuristic ranking rules).",
      isMock: false,
      isNoSignals: false,
      isDefaultComposite: false,
    };
  }
  return {
    label: scorer.name,
    badgeText: "Run scorer",
    badgeTone: "neutral",
    detail: `Window scorer: ${scorer.name}.`,
    isMock: false,
    isNoSignals: false,
    isDefaultComposite: false,
  };
}

// --- Windowed SVG path builder for zoomed/whole-stream charts -----------------------------------

export interface WindowedActivityPaths {
  chat: string[];
  loudness: string[];
  chatGaps: Array<{
    leftPct: number;
    widthPct: number;
    startS: number;
    endS: number;
  }>;
}

function fmtCoord(n: number): string {
  return Number(n.toFixed(2)).toString();
}

function buildSpanPaths(
  heights: readonly (number | null)[],
  stepS: number,
  durationS: number,
  span: TimeWindow,
  {
    area,
    top = 18,
    floor = CURVE_FLOOR,
  }: { area: boolean; top?: number; floor?: number },
): string[] {
  const spanLen = Math.max(1, span.endS - span.startS);
  const toX = (s: number) =>
    clamp(((s - span.startS) / spanLen) * VIEW_W, 0, VIEW_W);
  const base = VIEW_H - floor;
  const toY = (h: number) => base - h * (base - top);

  const firstBin = Math.max(0, Math.floor(span.startS / stepS) - 1);
  const lastBin = Math.min(heights.length - 1, Math.ceil(span.endS / stepS));
  if (lastBin < firstBin) return [];

  const sliced = heights
    .slice(firstBin, lastBin + 1)
    .map((h, offset) => ((firstBin + offset) * stepS < durationS ? h : null));

  return seriesRuns(sliced).map(([runStart, runEnd]) => {
    const absStart = firstBin + runStart;
    const absEnd = firstBin + runEnd;
    const vertices: [number, number][] = [];
    const startEdgeS = clamp(absStart * stepS, span.startS, span.endS);
    vertices.push([toX(startEdgeS), toY(sliced[runStart] ?? 0)]);
    for (let offset = runStart; offset <= runEnd; offset += 1) {
      const bin = firstBin + offset;
      const binStart = bin * stepS;
      const binEnd = Math.min((bin + 1) * stepS, durationS);
      const centre = (binStart + binEnd) / 2;
      if (centre > span.startS && centre < span.endS) {
        vertices.push([toX(centre), toY(sliced[offset] ?? 0)]);
      }
    }
    const endEdgeS = clamp((absEnd + 1) * stepS, span.startS, span.endS);
    const endX = toX(endEdgeS);
    vertices.push([endX, toY(sliced[runEnd] ?? 0)]);

    const line = vertices
      .map(
        ([vx, vy], i) =>
          `${i === 0 ? "M" : "L"}${fmtCoord(vx)} ${fmtCoord(vy)}`,
      )
      .join(" ");
    if (!area) return line;
    return `${line} L${fmtCoord(endX)} ${VIEW_H} L${fmtCoord(vertices[0][0])} ${VIEW_H} Z`;
  });
}

/**
 * SVG paths for chat (filled amber area) and loudness (blue line) mapped directly onto `span`,
 * using the same robust whole-stream normalization as `ActivityCurve`.
 */
export function windowedActivityPaths(
  activity: Activity | null | undefined,
  durationS: number,
  span: TimeWindow,
): WindowedActivityPaths | null {
  const safeDur = safeDuration(durationS);
  const series = drawableActivity(activity, safeDur);
  if (
    !activity ||
    !(activity.step_s > 0) ||
    (!series.chat && !series.loudness)
  ) {
    return null;
  }
  const stepS = activity.step_s;
  const spanLen = Math.max(1, span.endS - span.startS);

  const rawGaps = series.chat
    ? missingStretches(series.chat, stepS, safeDur)
    : [];
  const chatGaps = rawGaps
    .map((g) => {
      const s = Math.max(g.startS, span.startS);
      const e = Math.min(g.endS, span.endS);
      if (e <= s) return null;
      return {
        startS: s,
        endS: e,
        leftPct: ((s - span.startS) / spanLen) * 100,
        widthPct: ((e - s) / spanLen) * 100,
      };
    })
    .filter((g): g is NonNullable<typeof g> => g !== null);

  return {
    chat: series.chat
      ? buildSpanPaths(
          normalizeSeries(series.chat, "chat"),
          stepS,
          safeDur,
          span,
          { area: true },
        )
      : [],
    loudness: series.loudness
      ? buildSpanPaths(
          normalizeSeries(series.loudness, "loudness"),
          stepS,
          safeDur,
          span,
          { area: false, top: LOUDNESS_TOP },
        )
      : [],
    chatGaps,
  };
}
