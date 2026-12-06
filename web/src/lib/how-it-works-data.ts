// The model comparison on `/how-it-works` (#354). The numbers are exp-006's
// `experiments/exp-006-lightgbm/metrics.json`, `scorers.<key>.metrics` (fractions, as saved), which
// reran exp-004's baselines and exp-005's logistic regression on the same data with identical
// results. Dataset v1, fold 0: 5 VODs of one validation streamer, which no model trained on. Means
// with 95% VOD-bootstrap intervals. A test checks every value against `metrics.json`; to show
// another run, change the rows here and the test's source together.

export interface Estimate {
  /** Fraction, as saved in `metrics.json`. */
  mean: number;
  ciLow: number;
  ciHigh: number;
}

export interface ModelRow {
  /** The scorer's key in `metrics.json`. */
  key: string;
  name: string;
  /** What the scorer looks at, in a few plain words. */
  how: string;
  /** Hit rate@10: share of the top 10 picks that viewers also clipped. */
  hitRate: Estimate;
  /** Top-clip recall@10: share of the 5 most-viewed clips the top 10 found. */
  topClips: Estimate;
  /** The plain sum the app's ranking is built on (the app adds its ranking rules on top). */
  appBasis?: boolean;
}

export const MODEL_ROWS: readonly ModelRow[] = [
  {
    key: "random",
    name: "Random",
    how: "Picks pieces at random",
    hitRate: { mean: 0.8064, ciLow: 0.775, ciHigh: 0.8364 },
    topClips: { mean: 0.1338, ciLow: 0.1014, ciHigh: 0.168 },
  },
  {
    key: "chat_spike",
    name: "Chat only",
    how: "Chat z",
    hitRate: { mean: 0.76, ciLow: 0.66, ciHigh: 0.86 },
    topClips: { mean: 0.19, ciLow: 0.04, ciHigh: 0.38025 },
  },
  {
    key: "loudness",
    name: "Loudness only",
    how: "Loudness z",
    hitRate: { mean: 0.86, ciLow: 0.82, ciHigh: 0.9 },
    topClips: { mean: 0.14, ciLow: 0.04, ciHigh: 0.23025 },
  },
  {
    key: "chat_loudness",
    name: "Chat + loudness",
    how: "Chat z + loudness z",
    hitRate: { mean: 0.84, ciLow: 0.8, ciHigh: 0.88 },
    topClips: { mean: 0.2, ciLow: 0.0, ciHigh: 0.5 },
    appBasis: true,
  },
  {
    key: "logreg",
    name: "Logistic regression",
    how: "Adds up 39 signals, each with a learned weight",
    hitRate: { mean: 0.86, ciLow: 0.72, ciHigh: 0.96 },
    topClips: { mean: 0.36, ciLow: 0.16, ciHigh: 0.54 },
  },
  {
    // The tuned model, exp-006's pre-specified result (not the untuned `lightgbm_defaults`).
    key: "lightgbm",
    name: "LightGBM",
    how: "Many small yes/no rules that vote",
    hitRate: { mean: 0.886666666667, ciLow: 0.86, ciHigh: 0.9 },
    topClips: {
      mean: 0.266666666667,
      ciLow: 0.066666666667,
      ciHigh: 0.483333333333,
    },
  },
];

/** A fraction as a whole percent: 0.8867 → 89. */
export function wholePercent(fraction: number): number {
  return Math.round(fraction * 100);
}
