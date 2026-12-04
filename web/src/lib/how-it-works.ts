// Pure data transforms for `/how-it-works` (#354): turn a real `AnalysisResult` into the
// 10-second window strip, signal summaries, smoothed z-score curve, peak-picking comparison,
// viewer-clip markers and Top 10 walkthrough view models.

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
  analyzedWindow,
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
  ScorerInfo,
} from "@/lib/api/types";
import { PIPELINE_CONSTANTS } from "@/lib/how-it-works-data";

export type WalkthroughScope = "range" | "whole";

/** The active time window shown by the walkthrough charts. */
export function walkthroughSpan(
  result: Pick<AnalysisResult, "analysis_range"> & {
    vod: Pick<AnalysisResult["vod"], "duration_s">;
  },
  scope: WalkthroughScope,
): { span: TimeWindow; rangeWindow: TimeWindow | null; durationS: number } {
  const durationS = safeDuration(result.vod.duration_s);
  const rangeWindow = analyzedWindow(result.analysis_range, durationS);
  const span =
    scope === "range" && rangeWindow !== null
      ? rangeWindow
      : { startS: 0, endS: durationS };
  return { span, rangeWindow, durationS };
}

// --- Step 1: 10-second windows ------------------------------------------------------------------

export interface WindowCell {
  /** 1-based index of this 10-second window from the start of the VOD. */
  windowNumber: number;
  startS: number;
  endS: number;
  chatRate: number | null;
  loudnessDbfs: number | null;
  /** Normalized heights in [0, 1] for compact bar rendering; null when missing. */
  chatNorm: number | null;
  loudnessNorm: number | null;
  /** True when `activity.chat` exists on the VOD but this window falls in a `null` gap. */
  chatMissing: boolean;
  /** True when this window overlaps the currently focused candidate. */
  inFocusCandidate: boolean;
  /** Best rank (1..10) of any top-10 candidate overlapping this window, or null. */
  topRank: number | null;
  /** True when any viewer-clipped candidate overlaps this window. */
  hasViewerClips: boolean;
}

export interface WindowStrip {
  stripStartS: number;
  stripEndS: number;
  /** Total 10-second windows scored by the pipeline for this analysis. */
  totalWindows: number;
  /** Activity bin width in seconds, or null when the result has no activity. */
  activityStepS: number | null;
  /** How many 10-second windows each activity bin averages, or null without activity. */
  windowsPerActivityBin: number | null;
  windows: WindowCell[];
}

function overlaps(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && aEnd > bStart;
}

/**
 * Total 10-second windows for the analyzed span (dropping a final partial window shorter than
 * 5 s, matching `docs/data/labeling.md` § 3). Prefers `result.n_windows` when recorded.
 */
export function expectedWindowCount(
  result: Pick<AnalysisResult, "n_windows" | "analysis_range"> & {
    vod: Pick<AnalysisResult["vod"], "duration_s">;
  },
): number {
  if (
    typeof result.n_windows === "number" &&
    Number.isFinite(result.n_windows) &&
    result.n_windows >= 0
  ) {
    return Math.round(result.n_windows);
  }
  const durationS = safeDuration(result.vod.duration_s);
  const range = analyzedWindow(result.analysis_range, durationS);
  const length = range ? range.endS - range.startS : durationS;
  const full = Math.floor(length / PIPELINE_CONSTANTS.windowS);
  const remainder = length - full * PIPELINE_CONSTANTS.windowS;
  return remainder >= PIPELINE_CONSTANTS.minTailWindowS ? full + 1 : full;
}

/**
 * Build a zoomed strip of `windowCount` consecutive 10-second windows (default 12 = 2 minutes),
 * centered on `focusCandidate` (or the #1 candidate, or the midpoint of the analyzed span).
 */
export function buildWindowStrip(
  result: AnalysisResult,
  focusCandidate?: Candidate | null,
  windowCount = 12,
): WindowStrip {
  const durationS = safeDuration(result.vod.duration_s);
  const range = analyzedWindow(result.analysis_range, durationS);
  const boundsStartS = range ? range.startS : 0;
  const boundsEndS = range ? range.endS : durationS;
  const windowS = PIPELINE_CONSTANTS.windowS;

  const top10 = topTenCandidates(result.candidates);
  const focus = focusCandidate ?? top10[0] ?? null;
  const focusMidS = focus
    ? (focus.start_s + focus.end_s) / 2
    : (boundsStartS + boundsEndS) / 2;

  const spanLen = Math.max(windowS, boundsEndS - boundsStartS);
  const count = Math.max(
    1,
    Math.min(windowCount, Math.ceil(spanLen / windowS)),
  );
  const stripSpanS = count * windowS;

  const gridOrigin = Math.floor(boundsStartS / windowS) * windowS;
  const maxStart = Math.max(
    gridOrigin,
    Math.floor(Math.max(boundsStartS, boundsEndS - stripSpanS) / windowS) *
      windowS,
  );
  const rawStart = Math.round((focusMidS - stripSpanS / 2) / windowS) * windowS;
  const stripStartS = clamp(rawStart, gridOrigin, maxStart);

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

  const viewerClipped = result.candidates.filter(
    (c) => c.n_viewer_clips > 0 || c.source !== "discovered",
  );

  const windows: WindowCell[] = [];
  for (let i = 0; i < count; i += 1) {
    const startS = stripStartS + i * windowS;
    if (startS >= durationS) break;
    const endS = Math.min(startS + windowS, durationS);
    if (
      endS - startS < PIPELINE_CONSTANTS.minTailWindowS &&
      windows.length > 0
    ) {
      break;
    }
    const midS = (startS + endS) / 2;
    const bin = stepS !== null ? Math.floor(midS / stepS) : -1;

    const chatRate =
      series.chat && bin >= 0 && bin < series.chat.length
        ? series.chat[bin]
        : null;
    const loudnessDbfs =
      series.loudness && bin >= 0 && bin < series.loudness.length
        ? series.loudness[bin]
        : null;
    const chatNorm =
      chatNormSeries && bin >= 0 && bin < chatNormSeries.length
        ? chatNormSeries[bin]
        : null;
    const loudnessNorm =
      loudNormSeries && bin >= 0 && bin < loudNormSeries.length
        ? loudNormSeries[bin]
        : null;
    const chatMissing = Boolean(series.chat && chatRate === null);

    let topRank: number | null = null;
    for (const c of top10) {
      if (overlaps(startS, endS, c.start_s, c.end_s)) {
        if (topRank === null || c.rank < topRank) topRank = c.rank;
      }
    }

    const inFocusCandidate = focus
      ? overlaps(startS, endS, focus.start_s, focus.end_s)
      : false;
    const hasViewerClips = viewerClipped.some((c) =>
      overlaps(startS, endS, c.start_s, c.end_s),
    );

    windows.push({
      windowNumber: Math.floor(startS / windowS) + 1,
      startS,
      endS,
      chatRate,
      loudnessDbfs,
      chatNorm,
      loudnessNorm,
      chatMissing,
      inFocusCandidate,
      topRank,
      hasViewerClips,
    });
  }

  const stripEndS =
    windows.length > 0 ? windows[windows.length - 1].endS : stripStartS;

  return {
    stripStartS,
    stripEndS,
    totalWindows: expectedWindowCount(result),
    activityStepS: stepS,
    windowsPerActivityBin:
      stepS !== null ? Math.max(1, Math.round(stepS / windowS)) : null,
    windows,
  };
}

// --- Step 2: Signal summary & viewer-clip markers -----------------------------------------------

export interface ViewerClipMarker {
  candidateId: string;
  rank: number;
  startS: number;
  endS: number;
  midS: number;
  nViewerClips: number;
  source: CandidateSource;
}

export interface SignalStats {
  hasChat: boolean;
  hasLoudness: boolean;
  chatPeak: { value: number; timeS: number } | null;
  chatMean: number | null;
  loudnessPeak: { value: number; timeS: number } | null;
  loudnessMean: number | null;
  chatMissingStretches: Stretch[];
  chatMissingTotalS: number;
  viewerClipMarkers: ViewerClipMarker[];
  nViewerClipsTotal: number | null;
}

function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function stdOf(values: readonly number[], mean: number): number {
  if (values.length < 2) return 0;
  let sumSq = 0;
  for (const v of values) {
    const diff = v - mean;
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq / values.length);
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function findPeakInSpan(
  values: readonly (number | null)[],
  stepS: number,
  durationS: number,
  span: TimeWindow,
): { value: number; timeS: number } | null {
  let best: { value: number; timeS: number } | null = null;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v === null) continue;
    const startS = i * stepS;
    const endS = Math.min(startS + stepS, durationS);
    if (!overlaps(startS, endS, span.startS, span.endS)) continue;
    if (best === null || v > best.value) {
      best = { value: v, timeS: (startS + endS) / 2 };
    }
  }
  return best;
}

/** Summarize chat, loudness and viewer-clip markers inside `span`. */
export function summarizeSignals(
  result: AnalysisResult,
  span: TimeWindow,
): SignalStats {
  const durationS = safeDuration(result.vod.duration_s);
  const series = drawableActivity(result.activity, durationS);
  const stepS = result.activity?.step_s ?? 0;

  const chatFinite = (series.chat ?? []).filter((v): v is number => v !== null);
  const loudFinite = (series.loudness ?? []).filter(
    (v): v is number => v !== null,
  );
  const audibleFinite = loudFinite.filter((v) => v > -59.5);

  const chatMissingStretches =
    series.chat && stepS > 0
      ? missingStretches(series.chat, stepS, durationS)
      : [];
  const chatMissingTotalS = chatMissingStretches.reduce(
    (sum, s) => sum + (s.endS - s.startS),
    0,
  );

  const viewerClipMarkers: ViewerClipMarker[] = result.candidates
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

  return {
    hasChat: Boolean(series.chat),
    hasLoudness: Boolean(series.loudness),
    chatPeak:
      series.chat && stepS > 0
        ? findPeakInSpan(series.chat, stepS, durationS, span)
        : null,
    chatMean: meanOf(chatFinite),
    loudnessPeak:
      series.loudness && stepS > 0
        ? findPeakInSpan(series.loudness, stepS, durationS, span)
        : null,
    loudnessMean: meanOf(audibleFinite.length > 0 ? audibleFinite : loudFinite),
    chatMissingStretches,
    chatMissingTotalS,
    viewerClipMarkers,
    nViewerClipsTotal: result.n_viewer_clips_total,
  };
}

// --- Step 3: Z-scores, smoothed score curve & peak picking --------------------------------------

export interface ScorePoint {
  index: number;
  startS: number;
  endS: number;
  midS: number;
  chatZ: number | null;
  loudnessZ: number | null;
  /** Combined z-score (`chatZ + loudnessZ`, missing family = 0 when the other exists). */
  rawScore: number | null;
  /** Centred 3-point rolling mean of `rawScore`. */
  smoothedScore: number | null;
}

export interface ScorePeak {
  index: number;
  timeS: number;
  smoothedScore: number;
  rawScore: number;
  /** True when the peak survives 60 s non-max suppression; false when suppressed by a taller neighbor. */
  kept: boolean;
}

export interface ActivityScoreCurve {
  stepS: number;
  hasChat: boolean;
  hasLoudness: boolean;
  points: ScorePoint[];
  minScore: number;
  maxScore: number;
  medianScore: number;
  peaks: ScorePeak[];
  keptPeakCount: number;
  suppressedPeakCount: number;
}

const ZERO_STD_EPS = 1e-6;

function zScoreSeries(values: readonly (number | null)[]): (number | null)[] {
  const finite = values.filter((v): v is number => v !== null);
  const mean = meanOf(finite);
  if (mean === null) return values.map(() => null);
  const std = stdOf(finite, mean);
  return values.map((v) => {
    if (v === null) return null;
    return std < ZERO_STD_EPS ? 0 : (v - mean) / std;
  });
}

/**
 * Centred rolling mean over `windowSize` (default 3) bins, matching the smoothing step in
 * `src/autoclipper/models/candidates.py`. Ignores null neighbors; returns null if the bin itself
 * has no score.
 */
export function rollingMean(
  values: readonly (number | null)[],
  windowSize = PIPELINE_CONSTANTS.smoothWindows,
): (number | null)[] {
  const radius = Math.floor(Math.max(1, windowSize) / 2);
  return values.map((center, i) => {
    if (center === null) return null;
    let sum = 0;
    let count = 0;
    const from = Math.max(0, i - radius);
    const to = Math.min(values.length - 1, i + radius);
    for (let j = from; j <= to; j += 1) {
      const val = values[j];
      if (val !== null) {
        sum += val;
        count += 1;
      }
    }
    return count > 0 ? sum / count : null;
  });
}

/**
 * Local maxima of `smoothedScore` above the span median, with greedy non-max suppression dropping
 * peaks within `minGapS` (60 s) of a higher-scoring peak — mirroring `candidates.py`.
 */
export function detectScorePeaks(
  points: readonly ScorePoint[],
  minGapS = PIPELINE_CONSTANTS.minGapS,
): ScorePeak[] {
  const finiteSmoothed = points
    .map((p) => p.smoothedScore)
    .filter((v): v is number => v !== null);
  if (finiteSmoothed.length === 0) return [];
  const median = medianOf(finiteSmoothed);

  // Local maxima (plateaus count only if strictly higher than both neighboring runs).
  const rawPeaks: Omit<ScorePeak, "kept">[] = [];
  let i = 0;
  while (i < points.length) {
    const val = points[i].smoothedScore;
    if (val === null || val <= median) {
      i += 1;
      continue;
    }
    let end = i;
    while (end + 1 < points.length && points[end + 1].smoothedScore === val) {
      end += 1;
    }
    const leftVal = i > 0 ? points[i - 1].smoothedScore : null;
    const rightVal =
      end + 1 < points.length ? points[end + 1].smoothedScore : null;
    const higherThanLeft = leftVal === null || val > leftVal;
    const higherThanRight = rightVal === null || val > rightVal;
    if (higherThanLeft && higherThanRight) {
      // Snap to the highest raw score in the plateau (mirrors candidates.py peak snap).
      let bestIdx = i;
      for (let k = i; k <= end; k += 1) {
        const bestRaw = points[bestIdx].rawScore ?? -Infinity;
        const candRaw = points[k].rawScore ?? -Infinity;
        if (candRaw > bestRaw) bestIdx = k;
      }
      const peakPoint = points[bestIdx];
      rawPeaks.push({
        index: peakPoint.index,
        timeS: peakPoint.midS,
        smoothedScore: val,
        rawScore: peakPoint.rawScore ?? val,
      });
    }
    i = end + 1;
  }

  // Greedy non-max suppression: strongest raw score wins; neighbors within minGapS are suppressed.
  const order = [...rawPeaks].sort(
    (a, b) => b.rawScore - a.rawScore || a.timeS - b.timeS,
  );
  const keptTimes: number[] = [];
  const keptIndices = new Set<number>();
  for (const peak of order) {
    const tooClose = keptTimes.some((t) => Math.abs(peak.timeS - t) < minGapS);
    if (!tooClose) {
      keptTimes.push(peak.timeS);
      keptIndices.add(peak.index);
    }
  }

  return rawPeaks.map((peak) => ({
    ...peak,
    kept: keptIndices.has(peak.index),
  }));
}

/**
 * Compute per-step z-scores, combined `chat_loudness` score, 3-point smoothed score and detected
 * peaks from `result.activity`, sliced to `span`.
 */
export function computeActivityScores(
  activity: Activity | null | undefined,
  durationS: number,
  span: TimeWindow,
): ActivityScoreCurve | null {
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
  const chatZAll = series.chat ? zScoreSeries(series.chat) : null;
  const loudZAll = series.loudness ? zScoreSeries(series.loudness) : null;
  const len = Math.max(chatZAll?.length ?? 0, loudZAll?.length ?? 0);

  // Build whole-stream combined scores first so smoothing works cleanly across span edges.
  const rawAll: (number | null)[] = [];
  for (let i = 0; i < len; i += 1) {
    const startS = i * stepS;
    if (startS >= safeDur) {
      rawAll.push(null);
      continue;
    }
    const c = chatZAll && i < chatZAll.length ? chatZAll[i] : null;
    const l = loudZAll && i < loudZAll.length ? loudZAll[i] : null;
    if (c === null && l === null) {
      rawAll.push(null);
    } else {
      rawAll.push((c ?? 0) + (l ?? 0));
    }
  }
  const smoothedAll = rollingMean(rawAll, PIPELINE_CONSTANTS.smoothWindows);

  const points: ScorePoint[] = [];
  for (let i = 0; i < len; i += 1) {
    const startS = i * stepS;
    if (startS >= safeDur) break;
    const endS = Math.min(startS + stepS, safeDur);
    if (!overlaps(startS, endS, span.startS, span.endS)) continue;
    points.push({
      index: i,
      startS,
      endS,
      midS: (startS + endS) / 2,
      chatZ: chatZAll && i < chatZAll.length ? chatZAll[i] : null,
      loudnessZ: loudZAll && i < loudZAll.length ? loudZAll[i] : null,
      rawScore: rawAll[i],
      smoothedScore: smoothedAll[i],
    });
  }

  const finiteScores = points
    .flatMap((p) => [p.rawScore, p.smoothedScore])
    .filter((v): v is number => v !== null);
  if (finiteScores.length === 0) return null;

  const minScore = Math.min(0, ...finiteScores);
  const maxScore = Math.max(1, ...finiteScores);
  const finiteSmoothed = points
    .map((p) => p.smoothedScore)
    .filter((v): v is number => v !== null);
  const medianScore = medianOf(finiteSmoothed);
  const peaks = detectScorePeaks(points, PIPELINE_CONSTANTS.minGapS);

  return {
    stepS,
    hasChat: Boolean(series.chat),
    hasLoudness: Boolean(series.loudness),
    points,
    minScore,
    maxScore,
    medianScore,
    peaks,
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
  /** Shortest start-to-start spacing between chronologically adjacent top-10 clips. */
  minStartGapS: number | null;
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

/** Partition candidates into Top 10 + remainder with real length and spacing stats. */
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

  const chrono = [...top10].sort((a, b) => a.start_s - b.start_s);
  let minStartGapS: number | null = null;
  for (let i = 1; i < chrono.length; i += 1) {
    const gap = chrono[i].start_s - chrono[i - 1].start_s;
    if (minStartGapS === null || gap < minStartGapS) minStartGapS = gap;
  }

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
    minStartGapS,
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

/** Human-readable description of an `AnalysisResult.scorer`. */
export function scorerDisplayInfo(scorer: ScorerInfo): {
  label: string;
  detail: string;
} {
  if (scorer.kind === "mock" || scorer.name === "mock") {
    return {
      label: "Mock scorer",
      detail:
        "Browser mock fixture demonstrating the same pipeline shape; real runs use chat_loudness + #192 ranking rules.",
    };
  }
  if (scorer.name === "chat_loudness") {
    return {
      label: "Chat + loudness",
      detail:
        "Current app default: chat_msg_rate_z + audio_rms_max_z plus #192 ranking rules.",
    };
  }
  if (scorer.name === "chat_spike") {
    return {
      label: "Chat spike",
      detail: "Chat-only baseline: chat_msg_rate_z.",
    };
  }
  if (scorer.name === "loudness") {
    return {
      label: "Loudness",
      detail: "Audio-only baseline: audio_rms_max_z.",
    };
  }
  if (scorer.kind === "trained_model") {
    return {
      label: scorer.name,
      detail: scorer.run_id
        ? `Trained model (run ${scorer.run_id}).`
        : "Trained model scorer.",
    };
  }
  return {
    label: scorer.name,
    detail: "Window scorer.",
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

  // Include bins overlapping `span` (plus one adjacent bin on each side if non-null so the
  // stroke cleanly meets the left/right edges when zoomed into an analysis range).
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
