"use client";

// Trained-model feature weights (`exp-005`), plain-English math cards, and frozen dataset v1
// validation results (`exp-004` and `exp-005`) for `/how-it-works` (#354).
//
// Every number comes from `web/src/lib/how-it-works-data.ts`, transcribed verbatim from
// `experiments/exp-004-baselines/` and `experiments/exp-005-logreg/`.

import { Badge } from "@/components/ui/badge";
import { Card, CardHeader } from "@/components/ui/card";
import { Notice } from "@/components/ui/notice";
import {
  COMING_NEXT_SLOTS,
  EXPERIMENT_POPULATION,
  EXPERIMENT_RESULTS,
  LOGREG_COLLINEAR_PAIR,
  LOGREG_PAIRED_HIGHLIGHTS,
  LOGREG_TOP_FEATURES,
  PIPELINE_CONSTANTS,
  type ExperimentScorerRow,
  type MetricEstimate,
} from "@/lib/how-it-works-data";

// --- Step 3 companion: exp-005 logistic regression feature weights ------------------------------

export function LogregFeaturesChart() {
  const maxAbs = Math.max(
    ...LOGREG_TOP_FEATURES.map((f) => Math.abs(f.coefficient)),
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-tertiary">
        <span>
          Standardized coefficients from{" "}
          <code className="text-ink-secondary">exp-005-logreg</code> (39 chat +
          audio features, fold 0 training streamers)
        </span>
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2 rounded-[2px] bg-status-done"
            />
            Positive (+)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2 rounded-[2px] bg-status-warning"
            />
            Negative (−)
          </span>
        </div>
      </div>

      <ul
        aria-label="Strongest standardized logistic regression feature weights from exp-005"
        className="flex flex-col gap-2"
      >
        {LOGREG_TOP_FEATURES.map((item) => {
          const positive = item.coefficient >= 0;
          const pct = (Math.abs(item.coefficient) / maxAbs) * 100;
          const formatted = `${positive ? "+" : "−"}${Math.abs(item.coefficient).toFixed(3)}`;
          return (
            <li
              key={item.feature}
              className="rounded-control bg-surface-canvas px-3 py-2"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <span className="text-sm font-medium text-ink-primary">
                  {item.plainLabel}
                </span>
                <span
                  className={`text-sm font-semibold tabular-nums ${
                    positive ? "text-status-done" : "text-status-warning"
                  }`}
                >
                  {formatted}
                </span>
              </div>
              <div className="mt-1 flex items-center gap-2">
                <div
                  aria-hidden="true"
                  className="relative h-2 flex-1 overflow-hidden rounded-pill bg-surface-control"
                >
                  <span
                    style={{ width: `${Math.max(4, pct)}%` }}
                    className={`block h-full rounded-pill ${
                      positive ? "bg-status-done/80" : "bg-status-warning/80"
                    }`}
                  />
                </div>
                <span className="shrink-0 text-2xs text-ink-tertiary">
                  {item.family === "chat" ? "Chat" : "Audio"}
                </span>
              </div>
              <p className="mt-1 text-2xs text-ink-tertiary">
                <code className="text-ink-secondary">{item.feature}</code> ·{" "}
                {item.note}
              </p>
            </li>
          );
        })}
      </ul>

      <Notice tone="info" title="Read correlated weights with care">
        <p className="mt-0.5 text-2xs leading-relaxed text-ink-secondary">
          <code className="text-ink-primary">
            {LOGREG_COLLINEAR_PAIR.first.feature}
          </code>{" "}
          ({LOGREG_COLLINEAR_PAIR.first.coefficient.toFixed(3)}) and{" "}
          <code className="text-ink-primary">
            {LOGREG_COLLINEAR_PAIR.second.feature}
          </code>{" "}
          (+{LOGREG_COLLINEAR_PAIR.second.coefficient.toFixed(3)}) correlate at{" "}
          <strong className="font-medium text-ink-primary">
            r = {LOGREG_COLLINEAR_PAIR.pearsonR}
          </strong>{" "}
          over the training windows, so the model can trade one against the
          other (summed weight ≈ {LOGREG_COLLINEAR_PAIR.summedApprox}) and their
          individual signs are hard to interpret on their own. Coefficients
          describe associations in this one fitted model, not causal effects.
        </p>
      </Notice>
    </div>
  );
}

// --- Part 2: The math, in plain words -----------------------------------------------------------

function FormulaBlock({
  formula,
  caption,
}: {
  formula: string;
  caption: string;
}) {
  return (
    <div className="rounded-control border border-border-subtle bg-surface-canvas px-3 py-2.5">
      <p className="font-mono text-sm font-medium text-ink-primary tabular-nums">
        {formula}
      </p>
      <p className="mt-1 text-2xs leading-relaxed text-ink-tertiary">
        {caption}
      </p>
    </div>
  );
}

export function MathSection() {
  return (
    <section
      id="the-math"
      aria-labelledby="the-math-heading"
      className="flex scroll-mt-16 flex-col gap-4"
    >
      <div className="flex flex-col gap-1">
        <h2
          id="the-math-heading"
          className="text-base font-semibold text-ink-primary sm:text-lg"
        >
          The math, in plain words
        </h2>
        <p className="max-w-3xl text-sm text-ink-secondary">
          Four design choices from{" "}
          <code className="text-ink-primary">docs/ml/</code> and{" "}
          <code className="text-ink-primary">docs/data/labeling.md</code> that
          keep the ranking comparable across streamers and honest to evaluate.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* 1. Z-scores */}
        <Card
          as="article"
          tone="panel"
          padding="lg"
          className="flex flex-col gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-label font-semibold text-ink-primary">
              1. Z-scores put every channel on one scale
            </h3>
            <Badge tone="neutral">Normalization</Badge>
          </div>
          <p className="text-sm leading-relaxed text-ink-secondary">
            A huge streamer averages dozens of chat messages a second while a
            small channel averages one every few seconds, and microphones vary
            in volume. Rather than raw counts, every 10-second window is
            measured in standard deviations above that stream&apos;s own
            average.
          </p>
          <FormulaBlock
            formula="Chat: z(x) = (x − μ_VOD) / σ_VOD  ·  Audio RMS: (x − μ_VOD) / max(σ_VOD, 0.001)"
            caption={`Chat sets z = 0 when σ < ε. Audio RMS divides by max(σ_VOD, σ_floor) in linear RMS, where σ_floor = ${PIPELINE_CONSTANTS.audioStdFloorRms} (the positive linear RMS level corresponding to −60 dBFS) so constant muted stretches don't inflate z-scores. We also compute a 5-minute rolling z-score (${PIPELINE_CONSTANTS.rollingZWindows} windows) for sudden local jumps.`}
          />
          <p className="text-2xs text-ink-tertiary">
            For the separate Chat and Audio letter grades, signal strength is
            rounded to one decimal place before applying fixed bands (B ≥ 2.0, A
            ≥ 3.0). Source: <code>docs/ml/features.md</code>,{" "}
            <code>src/autoclipper/features/audio.py</code>,{" "}
            <code>docs/ml/scores-and-grades.md</code>.
          </p>
        </Card>

        {/* 2. Viewer clips as noisy labels & chat lag */}
        <Card
          as="article"
          tone="panel"
          padding="lg"
          className="flex flex-col gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-label font-semibold text-ink-primary">
              2. Viewer clips as noisy labels — and chat lag
            </h3>
            <Badge tone="signal">Positive-unlabeled</Badge>
          </div>
          <p className="text-sm leading-relaxed text-ink-secondary">
            A viewer clip proves someone cared about a stretch of the VOD, but
            no clip does not mean a moment was boring. Clips overlapping or
            within {PIPELINE_CONSTANTS.clipMergeGapS} s merge into one moment;
            windows at least {PIPELINE_CONSTANTS.negBufferS} s away from any
            merged moment serve as confident negatives, while the 60 s buffer
            around merged moments is excluded from training.
          </p>
          <FormulaBlock
            formula="w_pos = 1 + ln(1 + max_views / max(median_channel_views, 1))"
            caption={`Negatives weigh 1. Clip intervals use [max(vod_offset − duration, 0), vod_offset) because exp-002/003 confirmed Helix vod_offset marks clip ends (+${PIPELINE_CONSTANTS.clipEndResidualS} s). Chat peaks ${PIPELINE_CONSTANTS.chatLagPeakS} s (95% CI ${PIPELINE_CONSTANTS.chatLagCiLowS}–${PIPELINE_CONSTANTS.chatLagCiHighS} s) after loud moments, so offline features include chat lead windows t+1…t+3 (10–30 s ahead).`}
          />
          <p className="text-2xs text-ink-tertiary">
            Source: <code>docs/data/labeling.md</code>,{" "}
            <code>src/autoclipper/labels/annotations.py</code>,{" "}
            <code>experiments/exp-001</code>–<code>exp-003</code>.
          </p>
        </Card>

        {/* 3. Train / validation / test split by streamer */}
        <Card
          as="article"
          tone="panel"
          padding="lg"
          className="flex flex-col gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-label font-semibold text-ink-primary">
              3. Split by streamer, never by random window
            </h3>
            <Badge tone="accent">Held out by streamer</Badge>
          </div>
          <p className="text-sm leading-relaxed text-ink-secondary">
            Neighboring 10-second windows are strongly correlated and every
            channel has its own chat culture. A random window split would let a
            model memorize a streamer instead of generalizing to new channels.
          </p>
          <FormulaBlock
            formula={`${PIPELINE_CONSTANTS.pilotStreamers} pilot streamers → ${PIPELINE_CONSTANTS.trainStreamersPerFold} train / ${PIPELINE_CONSTANTS.valStreamersPerFold} validation / ${PIPELINE_CONSTANTS.testStreamersPerFold} test`}
            caption={`Leakage controls on dataset v1 (${PIPELINE_CONSTANTS.pilotVods} VODs, ${PIPELINE_CONSTANTS.pilotVodHours} hours): streamer-grouped folds frozen in splits/v1.json (fold 0 primary; test streamer held untouched until final reporting), cross-dataset scalers fitted on training streamers only, known Twitch clip URLs and clip-bot announcements stripped before counting chat, and viewer clips hidden during discovery evaluation.`}
          />
          <p className="text-2xs text-ink-tertiary">
            Source: <code>docs/data/labeling.md § 8</code>,{" "}
            <code>docs/ml/modeling-plan.md § 4</code>.
          </p>
        </Card>

        {/* 4. Top-clip recall@10 and hit rate@10 ceiling */}
        <Card
          as="article"
          tone="panel"
          padding="lg"
          className="flex flex-col gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-label font-semibold text-ink-primary">
              4. Top-clip recall@10 vs. the hit-rate ceiling
            </h3>
            <Badge tone="success">Evaluation</Badge>
          </div>
          <p className="text-sm leading-relaxed text-ink-secondary">
            Candidates (processed in descending score) match observed moments{" "}
            <strong className="font-medium text-ink-primary">one-to-one</strong>{" "}
            against widened moment intervals{" "}
            <code className="text-ink-primary">
              [ms − {PIPELINE_CONSTANTS.matchToleranceS}, me +{" "}
              {PIPELINE_CONSTANTS.matchToleranceS})
            </code>{" "}
            (largest widened overlap wins; each moment claimed at most once).{" "}
            <strong className="font-medium text-ink-primary">
              Hit rate@10
            </strong>{" "}
            is the fraction of returned top-10 candidates matched (on this
            channel&apos;s {EXPERIMENT_POPULATION.observedMoments} moments
            across {EXPERIMENT_POPULATION.vods} VODs, even Random reaches{" "}
            <strong className="font-medium text-ink-primary">80.6%</strong>).
          </p>
          <FormulaBlock
            formula="Top-clip recall@10 = matched distinct moments containing a top-5 viewer clip ÷ all distinct moments containing a top-5 viewer clip"
            caption={`Hit rate@10 = matched top-10 candidates ÷ returned top-10 candidates (scored on fewer if a VOD yields < 10; 0 if none; VODs without moments are left out). Top-clip recall picks the VOD's ${EXPERIMENT_POPULATION.topViewedClips} highest-viewed clips, maps them to the distinct moments holding them (at most 5; a clip with no VOD offset is not replaced by the next one), and divides by that set's size — if all 5 belong to one moment, matching it gives 100%. The matching runs against all moments, so a candidate claims at most one. All CIs resample VODs (${EXPERIMENT_POPULATION.bootstrapResamples.toLocaleString("en-US")} bootstrap resamples).`}
          />
          <p className="text-2xs text-ink-tertiary">
            Source: <code>src/autoclipper/eval/metrics.py</code>,{" "}
            <code>docs/ml/evaluation.md § 3</code>,{" "}
            <code>experiments/exp-005-logreg/README.md</code>.
          </p>
        </Card>
      </div>
    </section>
  );
}

// --- Part 3: Validation results chart + table + coming-next slots -------------------------------

function formatCi(
  estimate: MetricEstimate | null,
  pendingIssue?: string,
): string {
  if (!estimate) return pendingIssue ? `TBD (${pendingIssue})` : "TBD";
  return `${estimate.meanPct.toFixed(1)}% (${estimate.ciLowPct.toFixed(1)}–${estimate.ciHighPct.toFixed(1)}%)`;
}

/** One horizontal dot-and-95%-CI whisker panel for a single metric. */
function MetricIntervalPanel({
  title,
  subtitle,
  rows,
  pick,
  randomBaselinePct,
  maxAxisPct,
}: {
  title: string;
  subtitle: string;
  rows: readonly ExperimentScorerRow[];
  pick: (row: ExperimentScorerRow) => MetricEstimate | null;
  randomBaselinePct: number;
  maxAxisPct: number;
}) {
  const ticks = maxAxisPct === 100 ? [0, 25, 50, 75, 100] : [0, 20, 40, 60];
  const randomLeftPct = (randomBaselinePct / maxAxisPct) * 100;

  return (
    <div className="flex flex-col gap-3 rounded-card border border-border-subtle bg-surface-canvas p-4">
      <div>
        <h3 className="text-sm font-semibold text-ink-primary">{title}</h3>
        <p className="text-2xs text-ink-tertiary">{subtitle}</p>
      </div>

      <div className="relative flex flex-col gap-2.5 pt-2">
        {rows.map((row) => {
          const metric = pick(row);
          const isTrained = row.kind === "trained";
          const isPending = row.kind === "pending";
          const lowPct = metric ? (metric.ciLowPct / maxAxisPct) * 100 : 0;
          const highPct = metric ? (metric.ciHighPct / maxAxisPct) * 100 : 0;
          const meanPct = metric ? (metric.meanPct / maxAxisPct) * 100 : 0;

          return (
            <div key={row.id} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-ink-primary">
                  <span
                    aria-hidden="true"
                    className={`inline-block shrink-0 ${
                      isTrained
                        ? "size-2 rotate-45 bg-accent"
                        : isPending
                          ? "size-2 rounded-full border border-dashed border-ink-tertiary"
                          : row.appBase
                            ? "size-2 rounded-full bg-signal"
                            : "size-2 rounded-full bg-ink-secondary"
                    }`}
                  />
                  {row.label}
                </span>
                <span className="text-2xs text-ink-secondary tabular-nums">
                  {formatCi(metric, row.pendingIssue)}
                </span>
              </div>

              <div className="relative h-5 w-full rounded-[4px] bg-surface-panel">
                <span
                  aria-hidden="true"
                  style={{ left: `${randomLeftPct}%` }}
                  className="pointer-events-none absolute inset-y-0 w-px border-l border-dashed border-ink-tertiary/55"
                />

                {metric ? (
                  <>
                    <span
                      aria-hidden="true"
                      style={{
                        left: `${lowPct}%`,
                        width: `${Math.max(highPct - lowPct, 0.5)}%`,
                      }}
                      className={`absolute top-1/2 h-1 -translate-y-1/2 rounded-pill ${
                        isTrained
                          ? "bg-accent/60"
                          : row.appBase
                            ? "bg-signal/60"
                            : "bg-ink-secondary/45"
                      }`}
                    />
                    <span
                      aria-hidden="true"
                      style={{ left: `${lowPct}%` }}
                      className="absolute top-1 bottom-1 w-px bg-ink-tertiary/70"
                    />
                    <span
                      aria-hidden="true"
                      style={{ left: `${highPct}%` }}
                      className="absolute top-1 bottom-1 w-px bg-ink-tertiary/70"
                    />
                    <span
                      aria-hidden="true"
                      style={{ left: `${meanPct}%` }}
                      className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 ${
                        isTrained
                          ? "size-2.5 rotate-45 bg-accent ring-2 ring-surface-panel"
                          : row.appBase
                            ? "size-2.5 rounded-full bg-signal ring-2 ring-surface-panel"
                            : "size-2.5 rounded-full bg-ink-primary ring-2 ring-surface-panel"
                      }`}
                    />
                  </>
                ) : (
                  <span className="flex h-full items-center pl-2.5 text-2xs text-ink-tertiary">
                    Awaiting {row.pendingIssue} run
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div
        aria-hidden="true"
        className="relative mt-0.5 h-4 border-t border-border-subtle text-[10px] text-ink-tertiary tabular-nums"
      >
        {ticks.map((tick, idx) => {
          const left = (tick / maxAxisPct) * 100;
          const align =
            idx === 0
              ? "translate-x-0"
              : idx === ticks.length - 1
                ? "-translate-x-full"
                : "-translate-x-1/2";
          return (
            <span
              key={tick}
              style={{ left: `${left}%` }}
              className={`absolute top-1 ${align}`}
            >
              {tick}%
            </span>
          );
        })}
      </div>
      <p className="text-[11px] text-ink-tertiary tabular-nums">
        Dashed line = Random ({randomBaselinePct.toFixed(1)}%). Bars show 95%
        VOD-bootstrap CIs (
        {EXPERIMENT_POPULATION.bootstrapResamples.toLocaleString("en-US")}{" "}
        resamples, n = {EXPERIMENT_POPULATION.vods} VODs).
      </p>
    </div>
  );
}

export function ExperimentResultsSection() {
  return (
    <section
      id="results"
      aria-labelledby="results-heading"
      className="flex scroll-mt-16 flex-col gap-4"
    >
      <Card as="div" tone="panel" padding="lg" className="flex flex-col gap-5">
        <CardHeader
          id="results-heading"
          title="Validation results (Dataset v1, Fold 0)"
          description={`Every number below comes directly from experiments/exp-004-baselines and experiments/exp-005-logreg on the frozen dataset v1 validation streamer (${EXPERIMENT_POPULATION.streamers} streamer, ${EXPERIMENT_POPULATION.vods} VODs, ${EXPERIMENT_POPULATION.scoredWindows.toLocaleString("en-US")} scored windows, ${EXPERIMENT_POPULATION.observedMoments} observed moments). Viewer clips are hidden during candidate discovery.`}
          actions={<Badge tone="accent">Test split untouched</Badge>}
        />

        <Notice
          tone="info"
          title="What the app uses today: chat_loudness + #192 ranking rules"
        >
          <p className="mt-0.5 text-2xs leading-relaxed text-ink-secondary">
            On 5 validation VODs, logistic regression reached{" "}
            <strong className="font-medium text-ink-primary">36.0%</strong>{" "}
            top-clip recall@10 vs.{" "}
            <strong className="font-medium text-ink-primary">20.0%</strong> for
            chat + loudness (paired difference +
            {LOGREG_PAIRED_HIGHLIGHTS.vsChatLoudnessTopClipRecallPts.mean.toFixed(
              1,
            )}{" "}
            pts, 95% CI{" "}
            {LOGREG_PAIRED_HIGHLIGHTS.vsChatLoudnessTopClipRecallPts.ciLow.toFixed(
              1,
            )}{" "}
            to +
            {LOGREG_PAIRED_HIGHLIGHTS.vsChatLoudnessTopClipRecallPts.ciHigh.toFixed(
              1,
            )}
            ; only vs. Random does the paired CI clear zero at +
            {LOGREG_PAIRED_HIGHLIGHTS.vsRandomTopClipRecallPts.mean.toFixed(1)}{" "}
            pts, +
            {LOGREG_PAIRED_HIGHLIGHTS.vsRandomTopClipRecallPts.ciLow.toFixed(1)}{" "}
            to +
            {LOGREG_PAIRED_HIGHLIGHTS.vsRandomTopClipRecallPts.ciHigh.toFixed(
              1,
            )}
            ). Because the 5-VOD intervals are wide, exp-005 is{" "}
            <strong className="font-medium text-ink-primary">
              inconclusive
            </strong>{" "}
            — the app keeps ranking with{" "}
            <code className="text-ink-primary">chat_loudness</code> +{" "}
            <code className="text-ink-primary">#192</code> rules until LightGBM
            (<code>#43</code>) and multi-streamer validation (<code>#346</code>)
            decide the shipped model (<code>#47</code>).
          </p>
        </Notice>

        {/* Chart: side-by-side dot-and-whisker panels */}
        <figure
          aria-label="Validation chart comparing Random, Chat spike, Loudness, Chat plus loudness, Logistic regression, and pending LightGBM on top-clip recall at 10 and hit rate at 10 with 95% confidence intervals"
          className="flex flex-col gap-2"
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-ink-secondary">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block size-2 rounded-full bg-ink-primary"
              />
              Baseline
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block size-2 rounded-full bg-signal"
              />
              App base (chat + loudness)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block size-2 rotate-45 bg-accent"
              />
              Trained model (exp-005)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block size-2 rounded-full border border-dashed border-ink-tertiary"
              />
              Pending run
            </span>
          </div>

          <div
            data-testid="results-interval-chart"
            className="grid grid-cols-1 gap-3 lg:grid-cols-2"
          >
            <MetricIntervalPanel
              title="Top-clip recall@10 (matched distinct moments with a top-5 clip)"
              subtitle="Separates scorers sharply on this streamer"
              rows={EXPERIMENT_RESULTS}
              pick={(r) => r.topClipRecallAt10}
              randomBaselinePct={13.4}
              maxAxisPct={60}
            />
            <MetricIntervalPanel
              title="Hit rate@10 (fraction of returned top-10 candidates matched)"
              subtitle="One-to-one ±15 s match; near ceiling on 554 moments"
              rows={EXPERIMENT_RESULTS}
              pick={(r) => r.hitRateAt10}
              randomBaselinePct={80.6}
              maxAxisPct={100}
            />
          </div>
          <figcaption className="sr-only">
            On dataset v1 fold 0 validation (5 VODs), top-clip recall at 10 is
            13.4% for Random, 19.0% for Chat spike, 14.0% for Loudness, 20.0%
            for Chat plus loudness, and 36.0% for Logistic regression. Hit rate
            at 10 is 80.6% for Random, 76.0% for Chat spike, 86.0% for Loudness,
            84.0% for Chat plus loudness, and 86.0% for Logistic regression.
            LightGBM is pending issue 43.
          </figcaption>
        </figure>

        {/* Compact cited table */}
        <div className="overflow-x-auto rounded-card border border-border-subtle bg-surface-canvas">
          <table className="w-full min-w-[580px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border-subtle text-2xs font-medium text-ink-tertiary">
                <th scope="col" className="px-3 py-2.5">
                  Scorer
                </th>
                <th scope="col" className="px-3 py-2.5 text-right">
                  Hit rate@10 (95% CI)
                </th>
                <th scope="col" className="px-3 py-2.5 text-right">
                  Top-clip recall@10 (95% CI)
                </th>
                <th scope="col" className="px-3 py-2.5 text-right">
                  Validation average precision*
                </th>
                <th scope="col" className="px-3 py-2.5">
                  Source
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {EXPERIMENT_RESULTS.map((row) => (
                <tr
                  key={row.id}
                  className={
                    row.kind === "trained"
                      ? "bg-accent-soft/35"
                      : row.kind === "pending"
                        ? "text-ink-tertiary"
                        : ""
                  }
                >
                  <th
                    scope="row"
                    className="px-3 py-2.5 font-medium text-ink-primary"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>{row.label}</span>
                      {row.appBase && <Badge tone="signal">App base</Badge>}
                      {row.kind === "trained" && (
                        <Badge tone="accent">Trained</Badge>
                      )}
                      {row.pendingIssue && (
                        <Badge tone="neutral">{row.pendingIssue}</Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-2xs font-normal text-ink-tertiary">
                      {row.note}
                    </p>
                  </th>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary tabular-nums">
                    {formatCi(row.hitRateAt10, row.pendingIssue)}
                  </td>
                  <td className="px-3 py-2.5 text-right font-medium whitespace-nowrap text-ink-primary tabular-nums">
                    {formatCi(row.topClipRecallAt10, row.pendingIssue)}
                  </td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary tabular-nums">
                    {row.valAveragePrecision !== null
                      ? row.id === "random"
                        ? `${row.valAveragePrecision.toFixed(3)} (chance)`
                        : row.valAveragePrecision.toFixed(3)
                      : "TBD"}
                  </td>
                  <td className="px-3 py-2.5 text-2xs whitespace-nowrap text-ink-tertiary">
                    {row.source}
                  </td>
                </tr>
              ))}
              <tr className="text-ink-tertiary">
                <th
                  scope="row"
                  className="px-3 py-2.5 font-medium text-ink-secondary"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>Multi-streamer validation (≈20 VODs)</span>
                    <Badge tone="neutral">#346</Badge>
                  </div>
                  <p className="mt-0.5 text-2xs font-normal text-ink-tertiary">
                    4 non-test streamers rotated, adding NDCG@10
                  </p>
                </th>
                <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums">
                  TBD (#346)
                </td>
                <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums">
                  TBD (#346)
                </td>
                <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums">
                  —
                </td>
                <td className="px-3 py-2.5 text-2xs whitespace-nowrap">
                  Pending #346
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <p className="text-2xs text-ink-tertiary">
          *Window-level average precision over the validation streamer&apos;s{" "}
          {EXPERIMENT_POPULATION.confidentValWindows.toLocaleString("en-US")}{" "}
          confident windows (Random&apos;s 0.848 is positive prevalence =
          chance; <code>experiments/exp-005-logreg/metrics.json</code>).
          Baselines are identical in{" "}
          <code>experiments/exp-004-baselines/metrics.json</code> and{" "}
          <code>experiments/exp-005-logreg/metrics.json</code>.
        </p>

        {/* Explicitly marked slots for upcoming issues (#43, #346, #47) */}
        <div
          data-testid="coming-next-slots"
          className="rounded-card border border-dashed border-border-strong bg-surface-canvas p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink-primary">
              Reserved slots for upcoming experiments &amp; model selection
            </h3>
            <Badge tone="neutral">Updates in #43 · #346 · #47</Badge>
          </div>
          <ul className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
            {COMING_NEXT_SLOTS.map((slot) => (
              <li
                key={slot.issue}
                className="rounded-control bg-surface-panel p-3"
              >
                <div className="flex items-center gap-2">
                  <Badge tone="accent" mono>
                    {slot.issue}
                  </Badge>
                  <span className="text-xs font-semibold text-ink-primary">
                    {slot.title}
                  </span>
                </div>
                <p className="mt-1.5 text-2xs leading-relaxed text-ink-secondary">
                  {slot.detail}
                </p>
              </li>
            ))}
          </ul>
        </div>
      </Card>
    </section>
  );
}
