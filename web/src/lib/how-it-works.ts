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
 * `[0, durationS]`. Returns `null` when the whole VOD was ranked.
 *
 * Mock jobs ignore requested time ranges per api-contract.md § 11, so mock results always resolve
 * to `null` (the full synthetic fixture) unless `analysis_range` is explicitly set on the result.
 * Results carrying `window_scores` without `analysis_range` also ranked the whole VOD (#265
 * predates #354). Only pre-#265 non-mock results fall back to `jobOptions`.
 */
export function resolveRankedRange(
  result: Pick<AnalysisResult, "analysis_range"> & {
    vod: Pick<AnalysisResult["vod"], "duration_s">;
    scorer?: Pick<ScorerInfo, "kind" | "name">;
    window_scores?: WindowScores | null;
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
  if (result.scorer?.kind === "mock" || result.scorer?.name === "mock") {
    return null;
  }
  if (result.window_scores) {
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
    scorer?: Pick<ScorerInfo, "kind" | "name">;
    window_scores?: WindowScores | null;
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
  /** True when this window overlaps a saved viewer-clip moment (or legacy clip-backed candidate). */
  overlapsViewerMoment: boolean;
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
  hasSourceViewerMoments: boolean;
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

  const hasSourceViewerMoments = Array.isArray(result.viewer_moments);
  const sourceMoments = hasSourceViewerMoments
    ? (result.viewer_moments ?? [])
    : [];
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

    const overlapsClipBacked = clipBacked.some((c) =>
      overlaps(w.startS, w.endS, c.start_s, c.end_s),
    );
    const overlapsMoment = hasSourceViewerMoments
      ? sourceMoments.some((m) =>
          overlaps(w.startS, w.endS, m.start_s, m.end_s),
        )
      : overlapsClipBacked;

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
      overlapsViewerMoment: overlapsMoment,
      overlapsClipBackedCandidate: overlapsClipBacked,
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
    hasSourceViewerMoments,
    activityStepS: stepS,
    windowsPerActivityBin:
      stepS !== null
        ? Math.max(1, Math.round(stepS / PIPELINE_CONSTANTS.windowS))
        : null,
    windows,
    activityBins,
  };
}

// --- Step 2: Span-scoped signal summary, viewer-clip moments & legacy clip-backed markers -------

export interface ViewerMomentOverlapCandidate {
  candidateId: string;
  rank: number;
  startS: number;
  endS: number;
  source: CandidateSource;
}

export interface ViewerMomentMarker {
  id: string;
  index: number;
  startS: number;
  endS: number;
  midS: number;
  nClips: number;
  overlappingCandidates: ViewerMomentOverlapCandidate[];
}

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
  /** True when the result includes source `viewer_moments` from `merge_clips_into_moments`. */
  hasSourceViewerMoments: boolean;
  /** Source merged viewer-clip moments overlapping `span`, including moments outside any candidate. */
  viewerMoments: ViewerMomentMarker[];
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
  /** Ranked candidates overlapping `span` that have viewer-clip associations (legacy fallback). */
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

/** Summarize saved activity bins, source viewer moments, and clip-backed candidates inside `span`. */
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

  const hasSourceViewerMoments = Array.isArray(result.viewer_moments);
  const viewerMoments: ViewerMomentMarker[] = hasSourceViewerMoments
    ? (result.viewer_moments ?? [])
        .map((vm, index) => ({
          id: `vm-${index}`,
          index,
          startS: vm.start_s,
          endS: vm.end_s,
          midS: (vm.start_s + vm.end_s) / 2,
          nClips: vm.n_clips,
          overlappingCandidates: result.candidates
            .filter((c) => overlaps(c.start_s, c.end_s, vm.start_s, vm.end_s))
            .map((c) => ({
              candidateId: c.candidate_id,
              rank: c.rank,
              startS: c.start_s,
              endS: c.end_s,
              source: c.source,
            }))
            .sort((a, b) => a.rank - b.rank),
        }))
        .filter((vm) => overlaps(vm.startS, vm.endS, span.startS, span.endS))
        .sort((a, b) => a.startS - b.startS || a.endS - b.endS)
    : [];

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
  if (hasSourceViewerMoments) {
    spanSummary +=
      viewerMoments.length > 0
        ? ` ${viewerMoments.length} merged viewer-clip moment${viewerMoments.length === 1 ? "" : "s"} appear in this span.`
        : " No merged viewer-clip moments appear in this span.";
  } else {
    spanSummary +=
      clipBackedCandidates.length > 0
        ? ` ${clipBackedCandidates.length} clip-backed candidate${clipBackedCandidates.length === 1 ? "" : "s"} appear in this span.`
        : " No clip-backed candidates appear in this span.";
  }

  return {
    activityStepS: stepS,
    hasChat: Boolean(series.chat),
    hasLoudness: Boolean(series.loudness),
    hasSourceViewerMoments,
    viewerMoments,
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

/** Round full-precision rank scores for display only, keeping small non-zero values readable. */
export function formatRankScore(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs === 0) return "0.00";
  if (abs >= 0.01) return value.toFixed(2);
  if (abs >= 0.00001) return value.toFixed(6).replace(/\.?0+$/, "");
  return value.toExponential(2);
}

/**
 * Plateau-start local maxima of `smoothed`, matching `_peaks` in
 * `src/autoclipper/models/candidates.py` (edges count as lower).
 */
export function findSmoothedLocalMaxima(smoothed: readonly number[]): number[] {
  const n = smoothed.length;
  const peaks: number[] = [];
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && smoothed[j + 1] === smoothed[i]) {
      j += 1;
    }
    const higherBefore = i === 0 || smoothed[i - 1] < smoothed[i];
    const higherAfter = j === n - 1 || smoothed[j + 1] < smoothed[i];
    if (higherBefore && higherAfter) {
      peaks.push(i);
    }
    i = j + 1;
  }
  return peaks;
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface SavedScorePoint {
  windowIndex: number;
  startS: number;
  endS: number;
  midS: number;
  score: number;
  smoothed: number;
  isSmoothedMaximum: boolean;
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
  /** Original smoothed local-maximum window indices that snapped to this peak window. */
  snappedFromSmoothedIndices: number[];
  /** Kept peak window that suppressed this peak (when `kept` is false), if identified. */
  suppressedByWindowIndex: number | null;
  /** True when the suppressing kept peak tied this peak's score and won via earlier `start_s`. */
  suppressedByTie: boolean;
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
  smoothedMedian: number;
  smoothedPeakIndices: number[];
  smoothedPeakCount: number;
  peaks: SavedScorePeak[];
  snappedPeakCount: number;
  keptPeakCount: number;
  suppressedPeakCount: number;
}

/**
 * Transform full-precision saved `result.window_scores` into chart points, smoothed local maxima,
 * and snapped peak markers without rounding away fidelity. Returns `null` when the result predates
 * `window_scores` or when no windows were scored (`no_signals`).
 */
export function buildSavedScoreCurve(
  windowScores: WindowScores | null | undefined,
  durationS: number,
  knownCandidateIds?: ReadonlySet<string>,
): SavedScoreCurve | null {
  if (
    !windowScores ||
    !Array.isArray(windowScores.scores) ||
    windowScores.scores.length === 0
  ) {
    return null;
  }
  const safeDur = safeDuration(durationS);
  const rawPeakIndices = Array.isArray(windowScores.peak_indices)
    ? windowScores.peak_indices
    : [];
  const rawKeptIndices = Array.isArray(windowScores.kept_peak_indices)
    ? windowScores.kept_peak_indices
    : [];
  const rawCandidatePeaks = Array.isArray(windowScores.candidate_peaks)
    ? windowScores.candidate_peaks
    : [];
  const rawSmoothed = Array.isArray(windowScores.smoothed)
    ? windowScores.smoothed
    : [];
  const peakSet = new Set(rawPeakIndices);
  const keptSet = new Set(rawKeptIndices);
  const byWindow = new Map<number, string[]>();
  for (const cp of rawCandidatePeaks) {
    if (knownCandidateIds && !knownCandidateIds.has(cp.candidate_id)) continue;
    const list = byWindow.get(cp.window_index) ?? [];
    list.push(cp.candidate_id);
    byWindow.set(cp.window_index, list);
  }

  const smoothedValues = windowScores.scores.map((s, i) => rawSmoothed[i] ?? s);
  const smoothedPeakIndices = findSmoothedLocalMaxima(smoothedValues);
  const smoothedPeakSet = new Set(smoothedPeakIndices);

  // Map each smoothed local maximum to the raw window it snaps to (matching candidates.py).
  const half = Math.floor(windowScores.smooth_windows / 2);
  const snappedFromByPeak = new Map<number, number[]>();
  for (const sIdx of smoothedPeakIndices) {
    const lo = Math.max(0, sIdx - half);
    const hi = Math.min(windowScores.scores.length - 1, sIdx + half);
    let best = lo;
    for (let k = lo + 1; k <= hi; k += 1) {
      if (windowScores.scores[k] > windowScores.scores[best]) {
        best = k;
      }
    }
    const sources = snappedFromByPeak.get(best) ?? [];
    sources.push(sIdx);
    snappedFromByPeak.set(best, sources);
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
      smoothed: smoothedValues[i],
      isSmoothedMaximum: smoothedPeakSet.has(i),
      isPeak: peakSet.has(i),
      isKeptPeak: keptSet.has(i),
      candidateIds: byWindow.get(i) ?? [],
    };
  });

  const keptPeaksOrdered = rawKeptIndices
    .filter((idx) => idx >= 0 && idx < points.length)
    .map((idx) => points[idx])
    .sort((a, b) => b.score - a.score || a.startS - b.startS);

  const peaks: SavedScorePeak[] = rawPeakIndices
    .filter((idx) => idx >= 0 && idx < points.length)
    .map((idx) => {
      const p = points[idx];
      const kept = keptSet.has(idx);
      let suppressedByWindowIndex: number | null = null;
      let suppressedByTie = false;
      if (!kept) {
        const blocker = keptPeaksOrdered.find(
          (k) =>
            Math.abs(p.startS - k.startS) < windowScores.min_gap_s &&
            (k.score > p.score || (k.score === p.score && k.startS < p.startS)),
        );
        if (blocker) {
          suppressedByWindowIndex = blocker.windowIndex;
          suppressedByTie = blocker.score === p.score;
        }
      }
      return {
        windowIndex: idx,
        startS: p.startS,
        endS: p.endS,
        midS: p.midS,
        score: p.score,
        smoothed: p.smoothed,
        kept,
        snappedFromSmoothedIndices: snappedFromByPeak.get(idx) ?? [],
        suppressedByWindowIndex,
        suppressedByTie,
        candidateIds: p.candidateIds,
      };
    });

  const allVals = points.flatMap((p) => [p.score, p.smoothed]);
  const rawMin = Math.min(...allVals);
  const rawMax = Math.max(...allVals);
  const minScore = Math.min(0, rawMin);
  const maxScore = rawMax > minScore ? rawMax : minScore + 0.5;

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
    smoothedMedian: medianOf(smoothedValues),
    smoothedPeakIndices,
    smoothedPeakCount: smoothedPeakIndices.length,
    peaks,
    snappedPeakCount: peaks.length,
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
export function clipLengthLabel(
  clipLength: ClipLength | null | undefined,
  options?: { isMock?: boolean },
): {
  label: string;
  boundsS: [number, number];
  isKnown: boolean;
} {
  if (options?.isMock) {
    return {
      label: "Fixture intervals (mock ignores clip length)",
      boundsS: CLIP_LENGTHS_S.auto,
      isKnown: false,
    };
  }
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

export type RankingRulesState = "applied" | "off" | "unknown";

export interface ScorerDisplayInfo {
  label: string;
  badgeText: string;
  badgeTone: "neutral" | "accent" | "signal";
  detail: string;
  rulesState: RankingRulesState;
  rulesBadgeText: string;
  rulesNote: string;
  isMock: boolean;
  isNoSignals: boolean;
  isDefaultComposite: boolean;
}

function rulesProvenance(
  scorer: ScorerInfo,
  rulesApplied?: boolean | null,
): {
  rulesState: RankingRulesState;
  rulesBadgeText: string;
  rulesNote: string;
} {
  if (scorer.name === "no_signals") {
    return {
      rulesState: "off",
      rulesBadgeText: "#192 rules: off",
      rulesNote: "No windows were scored, so #192 ranking rules did not run.",
    };
  }
  if (rulesApplied === true) {
    return {
      rulesState: "applied",
      rulesBadgeText: "#192 rules: applied",
      rulesNote:
        "#192 ranking rules adjusted window scores before peak picking.",
    };
  }
  if (rulesApplied === false) {
    return {
      rulesState: "off",
      rulesBadgeText: "#192 rules: off",
      rulesNote: "#192 ranking rules were off for this run.",
    };
  }
  return {
    rulesState: "unknown",
    rulesBadgeText: "#192 rules: unknown",
    rulesNote:
      "Whether #192 ranking rules ran was not recorded on this older result.",
  };
}

/**
 * Honest description of an `AnalysisResult.scorer`, covering mock, single-family, no-signals,
 * composite and trained runs with an explicit three-state `#192` rule label (`applied`, `off`,
 * or `unknown`) for every scorer.
 */
export function scorerDisplayInfo(
  scorer: ScorerInfo,
  rulesApplied?: boolean | null,
): ScorerDisplayInfo {
  const rules = rulesProvenance(scorer, rulesApplied);

  if (scorer.kind === "mock" || scorer.name === "mock") {
    return {
      label: "Mock fixture",
      badgeText: "Fixture data",
      badgeTone: "neutral",
      detail: `Synthetic fixture data from browser mock mode (not a live VOD analysis). ${rules.rulesNote}`,
      ...rules,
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
        "Neither chat nor audio was available for this run, so no 10-second windows were scored, #192 ranking rules were off, and Twitch viewer-clip moments are returned in stream order with rank score 0.",
      ...rules,
      isMock: false,
      isNoSignals: true,
      isDefaultComposite: false,
    };
  }
  if (scorer.name === "chat_loudness") {
    const suffix =
      rules.rulesState === "applied"
        ? " with #192 ranking rules applied before peak picking."
        : rules.rulesState === "off"
          ? " with #192 ranking rules off."
          : " (whether #192 ranking rules ran was not recorded on this older result).";
    return {
      label: "Chat + loudness (chat_loudness)",
      badgeText: "Run scorer",
      badgeTone: "signal",
      detail: `This run used the app's default composite scorer: chat_msg_rate_z + audio_rms_max_z${suffix}`,
      ...rules,
      isMock: false,
      isNoSignals: false,
      isDefaultComposite: true,
    };
  }
  if (scorer.name === "chat_spike") {
    const suffix =
      rules.rulesState === "applied"
        ? " (degraded from the default composite scorer because audio was unavailable, with #192 ranking rules applied)."
        : rules.rulesState === "off"
          ? " with #192 ranking rules off (explicit single-family baseline or rules disabled)."
          : " (either selected explicitly or degraded from the default when audio was unavailable; whether #192 ranking rules ran was not recorded on this older result).";
    return {
      label: "Chat spike (chat_spike)",
      badgeText: "Single-family scorer",
      badgeTone: "signal",
      detail: `This run scored windows from chat_msg_rate_z only${suffix}`,
      ...rules,
      isMock: false,
      isNoSignals: false,
      isDefaultComposite: false,
    };
  }
  if (scorer.name === "loudness") {
    const suffix =
      rules.rulesState === "applied"
        ? " (degraded from the default composite scorer because chat was unavailable, with #192 ranking rules applied)."
        : rules.rulesState === "off"
          ? " with #192 ranking rules off (explicit single-family baseline or rules disabled)."
          : " (either selected explicitly or degraded from the default when chat was unavailable; whether #192 ranking rules ran was not recorded on this older result).";
    return {
      label: "Loudness (loudness)",
      badgeText: "Single-family scorer",
      badgeTone: "signal",
      detail: `This run scored windows from audio_rms_max_z only${suffix}`,
      ...rules,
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
      detail: `This run scored every 10-second window with raw log-odds from a trained model artifact. ${rules.rulesNote}`,
      ...rules,
      isMock: false,
      isNoSignals: false,
      isDefaultComposite: false,
    };
  }
  return {
    label: scorer.name,
    badgeText: "Run scorer",
    badgeTone: "neutral",
    detail: `Window scorer: ${scorer.name}. ${rules.rulesNote}`,
    ...rules,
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

/**
 * Clip a time-domain polyline `[(t, h), ...]` strictly to `[lo, hi]` with linear interpolation
 * at viewport crossings. Drops degenerate edge-only touches (zero horizontal span).
 */
function clipPolylineToSpan(
  pts: readonly [number, number][],
  lo: number,
  hi: number,
): [number, number][] {
  if (pts.length < 2 || hi <= lo) return [];
  const clipped: [number, number][] = [];
  const push = (t: number, h: number) => {
    const prev = clipped[clipped.length - 1];
    if (prev && Math.abs(prev[0] - t) < 1e-9 && Math.abs(prev[1] - h) < 1e-9) {
      return;
    }
    clipped.push([t, h]);
  };
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const [t0, h0] = pts[i];
    const [t1, h1] = pts[i + 1];
    if (t1 < lo || t0 > hi) continue;
    if (t1 === t0) {
      if (t0 >= lo && t0 <= hi) {
        push(t0, h0);
        push(t1, h1);
      }
      continue;
    }
    const c0 = Math.max(lo, t0);
    const c1 = Math.min(hi, t1);
    if (c1 < c0) continue;
    const y0 = h0 + ((c0 - t0) / (t1 - t0)) * (h1 - h0);
    const y1 = h0 + ((c1 - t0) / (t1 - t0)) * (h1 - h0);
    push(c0, y0);
    push(c1, y1);
  }
  if (
    clipped.length < 2 ||
    clipped[clipped.length - 1][0] - clipped[0][0] <= 1e-9
  ) {
    return [];
  }
  return clipped;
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
  const spanLen = Math.max(1e-6, span.endS - span.startS);
  const toX = (s: number) =>
    clamp(((s - span.startS) / spanLen) * VIEW_W, 0, VIEW_W);
  const base = VIEW_H - floor;
  const toY = (h: number) => base - h * (base - top);

  const bounded = heights.map((h, i) => (i * stepS < durationS ? h : null));
  const out: string[] = [];

  for (const [runStart, runEnd] of seriesRuns(bounded)) {
    const runStartS = runStart * stepS;
    const runEndS = Math.min((runEnd + 1) * stepS, durationS);
    if (runEndS <= span.startS || runStartS >= span.endS) continue;

    // Exact whole-VOD polyline for this contiguous run (matches `activity.ts`):
    // flat outer edges + bin centers.
    const pts: [number, number][] = [];
    pts.push([runStartS, bounded[runStart] ?? 0]);
    for (let bin = runStart; bin <= runEnd; bin += 1) {
      const binStart = bin * stepS;
      const binEnd = Math.min((bin + 1) * stepS, durationS);
      pts.push([(binStart + binEnd) / 2, bounded[bin] ?? 0]);
    }
    pts.push([runEndS, bounded[runEnd] ?? 0]);

    const clipped = clipPolylineToSpan(pts, span.startS, span.endS);
    if (clipped.length < 2) continue;

    const vertices = clipped.map(([t, h]) => [toX(t), toY(h)] as const);
    const line = vertices
      .map(
        ([vx, vy], i) =>
          `${i === 0 ? "M" : "L"}${fmtCoord(vx)} ${fmtCoord(vy)}`,
      )
      .join(" ");
    if (!area) {
      out.push(line);
    } else {
      const startX = vertices[0][0];
      const endX = vertices[vertices.length - 1][0];
      out.push(
        `${line} L${fmtCoord(endX)} ${VIEW_H} L${fmtCoord(startX)} ${VIEW_H} Z`,
      );
    }
  }
  return out;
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

// --- Single-overlay hit test against displayed chart markers ------------------------------------

export interface DisplayedPlotDot {
  id: string;
  x: number;
  y: number;
}

export type PlotHitResult =
  | { kind: "hit"; id: string }
  | { kind: "ambiguous"; nearbyIds: string[] }
  | { kind: "miss" };

export const PLOT_HIT_RADIUS_PX = 20;
export const PLOT_AMBIGUOUS_GAP_PX = 6;
export const PLOT_TIE_MARGIN_PX = 1.5;

/**
 * Hit test one pointer tap `(tapX, tapY)` against every displayed marker's layout coordinates
 * inside a chart plot. Returns the nearest marker within `radiusPx`, or `ambiguous` when markers
 * visually overlap (`< minGapPx` apart) or the tap lands equidistantly between two markers so the
 * caller can direct the user to the compact selector instead of picking the wrong marker.
 */
export function hitTestDisplayedDots(
  dots: readonly DisplayedPlotDot[],
  tapX: number,
  tapY: number,
  {
    radiusPx = PLOT_HIT_RADIUS_PX,
    minGapPx = PLOT_AMBIGUOUS_GAP_PX,
    tieMarginPx = PLOT_TIE_MARGIN_PX,
  }: { radiusPx?: number; minGapPx?: number; tieMarginPx?: number } = {},
): PlotHitResult {
  const within: Array<{ dot: DisplayedPlotDot; dist: number }> = [];
  for (const dot of dots) {
    const dist = Math.hypot(tapX - dot.x, tapY - dot.y);
    if (dist <= radiusPx) {
      within.push({ dot, dist });
    }
  }
  if (within.length === 0) return { kind: "miss" };
  within.sort((a, b) => a.dist - b.dist);
  const best = within[0];
  const overlapping = dots.filter(
    (other) =>
      other.id !== best.dot.id &&
      Math.hypot(other.x - best.dot.x, other.y - best.dot.y) < minGapPx,
  );
  if (overlapping.length > 0) {
    return {
      kind: "ambiguous",
      nearbyIds: [best.dot.id, ...overlapping.map((o) => o.id)],
    };
  }
  if (within.length > 1 && within[1].dist - best.dist < tieMarginPx) {
    return {
      kind: "ambiguous",
      nearbyIds: [best.dot.id, within[1].dot.id],
    };
  }
  return { kind: "hit", id: best.dot.id };
}
