// The model comparison on `/how-it-works` (#354, #371). The numbers are exp-012's sealed test,
// `experiments/exp-012-better-ranking/metrics.json`, `blind.models.<key>.<chat %>` (fractions, as
// saved): 30 VODs from 10 streamers no model had seen, scored once. Means over streamers with 95%
// intervals. A test checks every value against that file.

export interface Estimate {
  /** Fraction, as saved in `metrics.json`. */
  mean: number;
  ciLow: number;
  ciHigh: number;
}

export interface ModelRow {
  /** The scorer's key in `metrics.json` (`blind.models`). */
  key: string;
  name: string;
  /** How a scorer works, in a few plain words, when its name doesn't say it. */
  how?: string;
  /** Top-clip recall@10: share of the 5 most-viewed clips the top 10 found. */
  topClips: Estimate;
  /** The same with only 5% of the chatters left, a stand-in for a small channel's chat. */
  quietChat: Estimate;
  /** What the app ranks with: the model, or the fallback when the model can't be used. */
  role?: "app" | "fallback";
}

export const MODEL_ROWS: readonly ModelRow[] = [
  {
    key: "random",
    name: "Random",
    topClips: { mean: 0.0601, ciLow: 0.0423, ciHigh: 0.0779 },
    quietChat: { mean: 0.0601, ciLow: 0.0423, ciHigh: 0.0779 },
  },
  {
    key: "rules",
    name: "Chat + loudness + rules",
    how: "Lower scores at edges, silence and greetings",
    topClips: { mean: 0.2533, ciLow: 0.1375, ciHigh: 0.3692 },
    quietChat: { mean: 0.1839, ciLow: 0.0884, ciHigh: 0.2794 },
    role: "fallback",
  },
  {
    key: "shipped_model",
    name: "The model before",
    how: "Learned from 4 big streamers",
    topClips: { mean: 0.2772, ciLow: 0.1903, ciHigh: 0.3641 },
    quietChat: { mean: 0.1356, ciLow: 0.0524, ciHigh: 0.2187 },
  },
  {
    key: "pick",
    name: "The model now",
    how: "Learned from 36 big and small streamers",
    topClips: { mean: 0.3417, ciLow: 0.2412, ciHigh: 0.4421 },
    quietChat: { mean: 0.2583, ciLow: 0.1623, ciHigh: 0.3544 },
    role: "app",
  },
];

/** What one trained model reads and how it is built. */
export interface ModelFacts {
  /** How many signals it reads per 10-second piece. */
  signals: number;
  /** How many small trees each of its averaged copies adds up. */
  trees: number;
  /** How many copies are averaged. */
  runs: number;
  /** The score is the share of the stream's pieces a piece beats, 0 to 1. */
  scoreIsShare: boolean;
}

/** The app's model, `view-ranker-v1` (its `build.json`: `features`, `settings`). */
export const APP_MODEL: ModelFacts = {
  signals: 81,
  trees: 300,
  runs: 5,
  scoreIsShare: true,
};

/** `lightgbm-v1`, the model before it: results it ranked still open. */
const FIRST_MODEL: ModelFacts = {
  signals: 39,
  trees: 200,
  runs: 5,
  scoreIsShare: false,
};

/** The facts of the trained model a result names (`scorer.name`). */
export function modelFacts(scorerName: string | null): ModelFacts {
  return scorerName === "lightgbm_5seed" ? FIRST_MODEL : APP_MODEL;
}

/**
 * The app model's strongest signals, most first, in plain words: the largest shares of split gain
 * in `view-ranker-v1`'s `build.json` (`feature_importances`). In order: `react_unique_pct`,
 * `react_laugh_wide_pct` and `react_laugh_pct` (one line), `react_caps_pct`, `react_clip_pct`,
 * `react_returning_pct`. Gain says where the trees split, not how a signal moves the score; the
 * page shows the order only, with no numbers.
 */
export const STRONGEST_SIGNALS: readonly string[] = [
  "How many people are chatting",
  "Laughing in chat",
  "Typing in capitals",
  "Chat saying “clip”",
  "Quiet viewers speaking up",
];

/** A fraction as a whole percent: 0.8867 → 89. */
export function wholePercent(fraction: number): number {
  return Math.round(fraction * 100);
}
