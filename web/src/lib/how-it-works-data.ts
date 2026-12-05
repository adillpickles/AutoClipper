// Verified pipeline constants and frozen experiment numbers for `/how-it-works` (#354).
//
// Every value here is transcribed directly from `docs/` and `experiments/` (AGENTS.md § 6.3:
// never invent results). When #43 (LightGBM), #346 (multi-streamer validation) or #47 (shipped
// scorer selection) land, update the records below from their checked-in `metrics.json` files.

/** Windowing, labeling, candidate-generation and evaluation constants from `docs/`. */
export const PIPELINE_CONSTANTS = {
  /** `docs/data/labeling.md` § 3: fixed non-overlapping 10 s windows. */
  windowS: 10,
  strideS: 10,
  minTailWindowS: 5,
  /** `docs/ml/features.md` § Normalization: rolling z-score window count (5 min) and RMS floor. */
  rollingZWindows: 30,
  /** `src/autoclipper/features/audio.py`: 10^(-60/20) linear RMS floor corresponding to -60 dBFS. */
  audioStdFloorRms: 0.001,
  /** `docs/data/labeling.md` § 2, § 4: clip merging gap and confident-negative buffer. */
  clipMergeGapS: 5,
  negBufferS: 60,
  /** `docs/data/labeling.md` § 5, `experiments/exp-001`–`exp-003`. */
  chatLagPeakS: 12,
  chatLagCiLowS: 3,
  chatLagCiHighS: 16,
  chatElevatedS: 25,
  clipEndResidualS: 0.7,
  /** `docs/ml/modeling-plan.md` § 3, `src/autoclipper/models/candidates.py`. */
  smoothWindows: 3,
  minGapS: 60,
  preS: 20,
  postS: 10,
  defaultMinLenS: 20,
  defaultMaxLenS: 45,
  exportMaxLenS: 90,
  shortlistK: 50,
  topK: 10,
  /** `configs/ranking.yaml` / `src/autoclipper/models/ranking_rules.py`: `#192` configurable defaults. */
  edgeIntroOutroS: 180,
  edgeMinDurationS: 360,
  silenceFracMin: 0.95,
  greetingParticipationMin: 0.25,
  downweightFactor: 0.5,
  /** `docs/ml/evaluation.md` § 3, `src/autoclipper/eval/metrics.py`. */
  matchToleranceS: 15,
  topViewedClips: 5,
  /** `docs/data/labeling.md` § 8, `docs/project/status.md`: pilot dataset v1. */
  pilotStreamers: 5,
  pilotVods: 25,
  pilotVodHours: 103.44,
  trainStreamersPerFold: 3,
  valStreamersPerFold: 1,
  testStreamersPerFold: 1,
} as const;

/** Frozen dataset v1 fold 0 validation population (`exp-004` & `exp-005` `metrics.json`). */
export const EXPERIMENT_POPULATION = {
  datasetVersion: "v1",
  splitFile: "splits/v1.json",
  fold: 0,
  split: "val",
  streamers: 1,
  vods: 5,
  scoredWindows: 7297,
  observedMoments: 554,
  confidentValWindows: 4727,
  confidentValPositiveRatePct: 84.8,
  confidentTrainWindows: 16373,
  confidentTrainPositiveRatePct: 89.8,
  bootstrapResamples: 1000,
  topViewedClips: 5,
  toleranceS: 15,
  logregFeatureCount: 39,
} as const;

export interface MetricEstimate {
  /** Point estimate in percent (0–100). */
  meanPct: number;
  /** Lower bound of the 95% VOD-bootstrap interval in percent. */
  ciLowPct: number;
  /** Upper bound of the 95% VOD-bootstrap interval in percent. */
  ciHighPct: number;
}

export interface ExperimentScorerRow {
  id: string;
  label: string;
  kind: "baseline" | "trained" | "pending";
  note: string;
  source: string;
  /** True for the baseline currently powering the app (with #192 ranking rules). */
  appBase?: boolean;
  hitRateAt10: MetricEstimate | null;
  topClipRecallAt10: MetricEstimate | null;
  /** Window-level average precision over the 4,727 confident validation windows (`exp-005`). */
  valAveragePrecision: number | null;
  pendingIssue?: string;
}

/**
 * Validation results from `experiments/exp-004-baselines/metrics.json` and
 * `experiments/exp-005-logreg/metrics.json`, plus explicit TBD placeholders for `#43` and `#346`.
 * Percentages match the experiment README tables (one decimal place).
 */
export const EXPERIMENT_RESULTS: readonly ExperimentScorerRow[] = [
  {
    id: "random",
    label: "Random",
    kind: "baseline",
    note: "Mean of 100 seeds (0–99)",
    source: "exp-004",
    hitRateAt10: { meanPct: 80.6, ciLowPct: 77.5, ciHighPct: 83.6 },
    topClipRecallAt10: { meanPct: 13.4, ciLowPct: 10.1, ciHighPct: 16.8 },
    valAveragePrecision: 0.848,
  },
  {
    id: "chat_spike",
    label: "Chat spike",
    kind: "baseline",
    note: "chat_msg_rate_z",
    source: "exp-004",
    hitRateAt10: { meanPct: 76.0, ciLowPct: 66.0, ciHighPct: 86.0 },
    topClipRecallAt10: { meanPct: 19.0, ciLowPct: 4.0, ciHighPct: 38.0 },
    valAveragePrecision: 0.874,
  },
  {
    id: "loudness",
    label: "Loudness",
    kind: "baseline",
    note: "audio_rms_max_z",
    source: "exp-004",
    hitRateAt10: { meanPct: 86.0, ciLowPct: 82.0, ciHighPct: 90.0 },
    topClipRecallAt10: { meanPct: 14.0, ciLowPct: 4.0, ciHighPct: 23.0 },
    valAveragePrecision: 0.911,
  },
  {
    id: "chat_loudness",
    label: "Chat + loudness",
    kind: "baseline",
    note: "App base (evaluated without #192 rules)",
    source: "exp-004",
    appBase: true,
    hitRateAt10: { meanPct: 84.0, ciLowPct: 80.0, ciHighPct: 88.0 },
    topClipRecallAt10: { meanPct: 20.0, ciLowPct: 0.0, ciHighPct: 50.0 },
    valAveragePrecision: 0.914,
  },
  {
    id: "logreg",
    label: "Logistic regression",
    kind: "trained",
    note: "39 chat + audio features (seeds 0–2, identical)",
    source: "exp-005",
    hitRateAt10: { meanPct: 86.0, ciLowPct: 72.0, ciHighPct: 96.0 },
    topClipRecallAt10: { meanPct: 36.0, ciLowPct: 16.0, ciHighPct: 54.0 },
    valAveragePrecision: 0.93,
  },
  {
    id: "lightgbm",
    label: "LightGBM",
    kind: "pending",
    note: "Gradient-boosted trees on dataset v1",
    source: "Pending #43",
    hitRateAt10: null,
    topClipRecallAt10: null,
    valAveragePrecision: null,
    pendingIssue: "#43",
  },
] as const;

/** Paired per-VOD differences of logistic regression (`experiments/exp-005-logreg/README.md`). */
export const LOGREG_PAIRED_HIGHLIGHTS = {
  vsRandomTopClipRecallPts: { mean: 22.6, ciLow: 6.0, ciHigh: 38.7 },
  vsChatLoudnessTopClipRecallPts: { mean: 16.0, ciLow: -8.0, ciHigh: 39.0 },
  vsChatLoudnessHitRatePts: { mean: 2.0, ciLow: -8.0, ciHigh: 10.0 },
} as const;

export interface ModelFeatureWeight {
  feature: string;
  plainLabel: string;
  family: "chat" | "audio";
  /** Standardized logistic-regression coefficient from `exp-005-logreg/metrics.json`. */
  coefficient: number;
  note: string;
}

/**
 * Strongest non-collinear standardized coefficients from `experiments/exp-005-logreg/README.md`
 * (fitted on fold 0 training streamers). Descriptions stick strictly to each acoustic/chat
 * quantity and its fitted sign in this one model without causal claims. The collinear pair
 * (`chat_msg_rate_z` and `chat_unique_rate_z`, r = 0.99) is documented in `LOGREG_COLLINEAR_PAIR`.
 */
export const LOGREG_TOP_FEATURES: readonly ModelFeatureWeight[] = [
  {
    feature: "chat_laugh_rate",
    plainLabel: "Laugh-category chat rate",
    family: "chat",
    coefficient: 1.437,
    note: "Messages/sec matching laugh emotes or words in configs/lexicon.yaml (positive coefficient)",
  },
  {
    feature: "audio_zcr_mean",
    plainLabel: "Mean zero-crossing rate",
    family: "audio",
    coefficient: 0.499,
    note: "Mean frame zero-crossing rate per window (positive coefficient in this fitted model)",
  },
  {
    feature: "chat_hype_rate",
    plainLabel: "Hype-category chat rate",
    family: "chat",
    coefficient: 0.445,
    note: "Messages/sec matching hype emotes or words in configs/lexicon.yaml (positive coefficient)",
  },
  {
    feature: "audio_rms_std",
    plainLabel: "RMS loudness spread (std)",
    family: "audio",
    coefficient: 0.438,
    note: "Standard deviation of frame RMS energy within the 10 s window (positive coefficient)",
  },
  {
    feature: "chat_msg_rate",
    plainLabel: "Raw chat message rate",
    family: "chat",
    coefficient: 0.347,
    note: "Unstandardized messages per second in the window (positive coefficient)",
  },
  {
    feature: "audio_spectral_centroid_mean",
    plainLabel: "Mean spectral centroid",
    family: "audio",
    coefficient: -0.602,
    note: "Mean spectral centroid in Hz over Hann-windowed frames (negative coefficient)",
  },
  {
    feature: "audio_rms_mean",
    plainLabel: "Mean RMS energy",
    family: "audio",
    coefficient: -0.378,
    note: "Mean frame RMS energy across the window (negative coefficient once other audio features are included)",
  },
  {
    feature: "chat_keyword_rate",
    plainLabel: "Combined reaction keyword rate",
    family: "chat",
    coefficient: -0.344,
    note: "Messages/sec matching the general reaction keyword list (negative coefficient alongside laugh/hype rates)",
  },
] as const;

/**
 * Collinear top pair from `experiments/exp-005-logreg/README.md` (lines 78–79, 91–95).
 */
export const LOGREG_COLLINEAR_PAIR = {
  first: { feature: "chat_msg_rate_z", coefficient: -2.54 },
  second: { feature: "chat_unique_rate_z", coefficient: 1.733 },
  pearsonR: 0.99,
  summedApprox: -0.8,
} as const;

/**
 * Fixed conceptual series for illustrating 3-window smoothing (with partial edge windows) and
 * 60 s non-max suppression on older saved results that lack `window_scores`. Clearly marked as
 * an illustration, never as a run's measured scores.
 *
 * `smoothed` is the exact centred 3-window rolling mean (min_samples=1) of `raw`, with smoothed
 * local maxima at indices 2, 5 and 10 (each snapping to itself on `raw`), where index 5 (0:50)
 * sits 30 s from the taller peak at index 2 (0:20) and is suppressed, while index 10 (1:40) sits
 * 80 s away and survives.
 */
export const CONCEPT_ILLUSTRATION = {
  windowS: 10,
  raw: [-0.2, 0.3, 3.1, 0.2, 0.1, 2.4, 0.5, -0.3, -0.1, 0.4, 2.5, 0.8, 0.1],
  smoothed: [
    0.05, 1.0666666666666667, 1.2, 1.1333333333333333, 0.9, 1.0,
    0.8666666666666667, 0.03333333333333333, 0.0, 0.9333333333333333,
    1.2333333333333334, 1.1333333333333333, 0.45,
  ],
  smoothedPeakIndices: [2, 5, 10],
  keptIndices: [2, 10],
  suppressedIndices: [5],
} as const;

export interface RoadmapSlot {
  issue: string;
  title: string;
  detail: string;
}

/** Explicitly marked slots filled in by later issues (#43, #346, #47). */
export const COMING_NEXT_SLOTS: readonly RoadmapSlot[] = [
  {
    issue: "#43",
    title: "LightGBM on dataset v1",
    detail:
      "Train and evaluate gradient-boosted trees on the same fold 0 split to model non-linear feature combinations.",
  },
  {
    issue: "#346",
    title: "Multi-streamer validation (≈20 VODs + NDCG@10)",
    detail:
      "Rotate validation across all four non-test streamers with top-clip recall@10 as the headline metric to narrow these 5-VOD intervals.",
  },
  {
    issue: "#47",
    title: "Ship the winning scorer",
    detail:
      "Select the best validation scorer for the app and replace the current chat_loudness + #192 ranking-rules default if a trained model clearly wins.",
  },
] as const;
