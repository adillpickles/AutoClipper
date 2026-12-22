// The model comparison on `/how-it-works` (#354). The numbers are the pooled validation results of
// the check that picked the app's scorer: `experiments/exp-008-lightgbm-5-seed/metrics.json`,
// `pooled.scorers.<key>.metrics` (fractions, as saved), with logistic regression from
// `experiments/exp-007-all-streamers/metrics.json` (the same 20 VODs; every baseline there equals
// exp-008's exactly). Dataset v1, 20 VODs from 4 streamers, each scored by models that never
// trained on its streamer. Means with 95% VOD-bootstrap intervals. A test checks every value
// against its `metrics.json`; to show another run, change the rows here and the test together.
//
// The final held-out test (exp-009, #49) keeps its numbers private, so the page states its
// outcome in words only (in `under-the-hood.tsx`, `data-testid="held-out"`).

export interface Estimate {
  /** Fraction, as saved in `metrics.json`. */
  mean: number;
  ciLow: number;
  ciHigh: number;
}

/** Which experiment's `metrics.json` holds a row. */
export type ModelSource = "exp-007" | "exp-008";

export interface ModelRow {
  /** The scorer's key in `metrics.json` (`pooled.scorers`). */
  key: string;
  source: ModelSource;
  name: string;
  /** How a scorer works, in a few plain words, when its name doesn't say it. */
  how?: string;
  /** Hit rate@10: share of the top 10 picks that viewers also clipped. */
  hitRate: Estimate;
  /** Top-clip recall@10: share of the 5 most-viewed clips the top 10 found. */
  topClips: Estimate;
  /** What the app ranks with: the model, or the fallback when the model can't be used. */
  role?: "app" | "fallback";
}

export const MODEL_ROWS: readonly ModelRow[] = [
  {
    key: "random",
    source: "exp-008",
    name: "Random",
    hitRate: { mean: 0.83095, ciLow: 0.80214875, ciHigh: 0.8580025 },
    topClips: {
      mean: 0.194325,
      ciLow: 0.148749375,
      ciHigh: 0.247893333333,
    },
  },
  {
    key: "chat_spike",
    source: "exp-008",
    name: "Chat only",
    hitRate: { mean: 0.755, ciLow: 0.7, ciHigh: 0.81 },
    topClips: { mean: 0.318333333333, ciLow: 0.214979166667, ciHigh: 0.4475 },
  },
  {
    key: "loudness",
    source: "exp-008",
    name: "Loudness only",
    hitRate: { mean: 0.82, ciLow: 0.745, ciHigh: 0.880125 },
    topClips: {
      mean: 0.205833333333,
      ciLow: 0.1258125,
      ciHigh: 0.293333333333,
    },
  },
  {
    key: "chat_loudness",
    source: "exp-008",
    name: "Chat + loudness",
    hitRate: { mean: 0.78, ciLow: 0.715, ciHigh: 0.84 },
    topClips: {
      mean: 0.245833333333,
      ciLow: 0.131666666667,
      ciHigh: 0.381666666667,
    },
  },
  {
    key: "chat_loudness_rules",
    source: "exp-008",
    name: "Chat + loudness + rules",
    how: "Lower scores at edges, silence and greetings",
    hitRate: { mean: 0.79, ciLow: 0.73, ciHigh: 0.845 },
    topClips: {
      mean: 0.258333333333,
      ciLow: 0.139145833333,
      ciHigh: 0.3950625,
    },
    role: "fallback",
  },
  {
    key: "logreg",
    source: "exp-007",
    name: "Logistic regression",
    how: "Adds up 39 signals, each with a learned weight",
    hitRate: { mean: 0.855, ciLow: 0.8, ciHigh: 0.905125 },
    topClips: { mean: 0.3625, ciLow: 0.254125, ciHigh: 0.4975 },
  },
  {
    key: "lightgbm_5seed",
    source: "exp-008",
    name: "LightGBM, 5 runs averaged",
    how: "Many small yes/no rules that vote",
    hitRate: { mean: 0.87, ciLow: 0.825, ciHigh: 0.91 },
    topClips: { mean: 0.445833333333, ciLow: 0.355, ciHigh: 0.555 },
    role: "app",
  },
];

/** How many signals the trained models read per 10-second piece (exp-008's `checks.features`). */
export const MODEL_SIGNALS = 39;

/** How many models the app's scorer averages, and how many small trees each one adds up. */
export const MODEL_RUNS = 5;
export const MODEL_TREES = 200;

/**
 * The app model's strongest signals, most first, in plain words: the share of split gain in the
 * `lightgbm-v1` release (`members/seed<N>/run.json`, `feature_importances`), averaged over its
 * five models. In order: `chat_laugh_rate`, `audio_rms_std`, `audio_rms_max`,
 * `chat_msg_rate_lead3` and `_lead2` (one line), `chat_mean_len`. exp-006's tuned model has the
 * same top three. Gain says where the trees split, not how a signal moves the score; the page
 * shows the order only, with no numbers.
 */
export const STRONGEST_SIGNALS: readonly string[] = [
  "Laughing in chat",
  "How much the voice level swings",
  "The loudest moment",
  "Chat speed 20–30 seconds later",
  "Longer chat messages",
];

/** A fraction as a whole percent: 0.8867 → 89. */
export function wholePercent(fraction: number): number {
  return Math.round(fraction * 100);
}
