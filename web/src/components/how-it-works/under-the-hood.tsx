"use client";

// "Under the hood" on `/how-it-works` (#354), collapsed by default: the math view. What ranked the
// stream shown, then its math: the app's model as formulas with clip 1's saved score, or, for a
// stream the chat + loudness fallback ranked, clip 1's piece step by step with its real numbers.
// Then what the model learned from, and one table and plot comparing the scorers on streams
// they never trained on, with the final test's outcome in words. The main page stays the plain,
// visual view. The numbers live in `@/lib/how-it-works-data` (from `experiments/`).

import { useId, useState, type ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChevronDownIcon } from "@/components/ui/icons";
import { scoresAddUpSignals, type Explanation } from "@/lib/how-it-works";
import {
  MODEL_ROWS,
  MODEL_RUNS,
  MODEL_SIGNALS,
  MODEL_TREES,
  STRONGEST_SIGNALS,
  wholePercent,
  type Estimate,
} from "@/lib/how-it-works-data";
import {
  fixed,
  hasSignals,
  pieceMath,
  type PieceMath,
  roundedSum,
  scorePoints,
  type SignalMath,
} from "@/lib/how-it-works-math";

function Value({ estimate }: { estimate: Estimate }) {
  return (
    <span className="block text-right text-sm font-medium text-ink-primary tabular-nums">
      {wholePercent(estimate.mean)}%
    </span>
  );
}

/** A number, in brackets when negative, so "− (−0.86)" reads right. */
function paren(n: number, decimals = 2): string {
  return n < 0 ? `(−${fixed(-n, decimals)})` : fixed(n, decimals);
}

/** "0.73 + 5.36" or "0.73 − 0.40" from signed parts ("+0.73", "−0.40"). */
function sumText(parts: readonly string[]): string {
  return parts
    .map((p, i) => {
      const sign = p.startsWith("−") ? "−" : "+";
      const size = p.replace(/^[+−]/, "");
      if (i === 0) return sign === "−" ? p : size;
      return `${sign} ${size}`;
    })
    .join(" ");
}

/** "(7.40 − 4.94) ÷ 3.37 = +0.73", ending in the points the clip's steps show. */
function pointsLine(
  signal: SignalMath,
  shown: string,
  decimals: number,
): string {
  if (signal.value === null || signal.z === null)
    return "no reading, counts as 0";
  return `(${fixed(signal.value, decimals)} − ${paren(signal.mean, decimals)}) ÷ ${fixed(signal.std, decimals)} = ${shown}`;
}

function Row({
  label,
  formula,
  children,
}: {
  label: string;
  formula?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1 border-t border-border-subtle py-2.5 first:border-t-0 first:pt-0 sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)] sm:gap-3">
      <span className="text-sm font-medium text-ink-primary">{label}</span>
      <span className="font-mono text-2xs text-ink-secondary">{formula}</span>
      <span className="flex flex-col gap-0.5 font-mono text-sm text-ink-primary tabular-nums">
        {children}
      </span>
    </div>
  );
}

/** What viewer clips added to clip 1's score; nothing when nobody clipped it. */
function ClipsRow({ math }: { math: PieceMath | null }) {
  if (!math || math.clips <= 0) return null;
  const points = roundedSum([math.ruled, math.clips], math.final);
  return (
    <Row label="Viewer clips" formula="+ points for how many clipped it">
      <span>
        {points.parts[0]} + {points.parts[1]} = {points.total}
      </span>
    </Row>
  );
}

/** Clip 1's piece as math, in the same points as its steps: readings → points → score → rules
 * → viewer clips. */
function Walkthrough({ e, math }: { e: Explanation; math: PieceMath }) {
  const points = scorePoints(math, e.scoredFrom);
  const part = (kind: "chat" | "voice") =>
    points.parts.find((p) => p.kind === kind) ?? null;
  const chat = part("chat");
  const voice = part("voice");
  const rule = math.rule;

  return (
    <div
      className="flex flex-col gap-3 rounded-large bg-surface-panel p-4 sm:p-5"
      data-testid="walkthrough"
    >
      <p className="text-label font-semibold text-ink-primary">
        Clip 1, the math
      </p>
      <div className="flex flex-col">
        <Row label="Points" formula="(reading − usual) ÷ usual swing">
          {chat && math.chat && (
            <span>chat {pointsLine(math.chat, chat.shown, 2)}</span>
          )}
          {voice && math.loudness && (
            <span>voice {pointsLine(math.loudness, voice.shown, 3)}</span>
          )}
        </Row>
        <Row
          label="Score"
          formula={points.parts.map((p) => `${p.kind} points`).join(" + ")}
        >
          <span>
            {sumText(points.parts.map((p) => p.shown))} = {points.shownTotal}
          </span>
        </Row>
        <Row
          label="Rules"
          formula={
            rule
              ? "middle + share × (score − middle)"
              : "lower edges, silence, greetings"
          }
        >
          {rule ? (
            <span>
              {paren(rule.median)} + {fixed(rule.factor)} × ({points.shownTotal}{" "}
              − {paren(rule.median)}) = {fixed(math.ruled)}
            </span>
          ) : (
            <span>none here</span>
          )}
        </Row>
        <ClipsRow math={math} />
      </div>
      <p className="text-2xs text-ink-tertiary">
        Points are z-scores: usual is the average, swing its standard deviation.
        Voice readings are loudest levels, 0 to 1.
      </p>
    </div>
  );
}

/** What ranked the stream on screen, in a few words. */
function rankedWith(e: Explanation): string {
  const clips = e.trace?.clip_points ? " and viewer clips" : "";
  if (e.trainedModel) return `the trained model${clips}`;
  const by = {
    chat_and_voice: "chat + loudness (the app’s fallback)",
    chat: "chat alone",
    voice: "loudness alone",
    random: "random scores",
    most_replayed: "YouTube’s Most replayed data",
    no_signals: "viewer clips alone (no chat or audio)",
  }[e.scoredFrom];
  return `${by}${clips}`;
}

/** How the app's model turns a piece's signals into a score, with clip 1's saved score. */
function ModelMath({
  score,
  math,
}: {
  score: number | null;
  math: PieceMath | null;
}) {
  return (
    <div
      className="flex flex-col gap-3 rounded-large bg-surface-panel p-4 sm:p-5"
      data-testid="model-math"
    >
      <p className="text-label font-semibold text-ink-primary">
        How the model scores a piece
      </p>
      <div className="flex flex-col">
        <Row label="Signals" formula={`${MODEL_SIGNALS} numbers per piece`}>
          <span className="font-sans">
            chat speed, laughing, emotes, loudness, its swing…
          </span>
        </Row>
        <Row
          label="One model"
          formula={`m = tree₁ + tree₂ + … + tree${subscript(MODEL_TREES)}`}
        >
          <span className="font-sans">
            each tree asks a few yes/no questions
          </span>
        </Row>
        <Row
          label="Score"
          formula={`score = (m₁ + … + m${subscript(MODEL_RUNS)}) ÷ ${MODEL_RUNS}`}
        >
          {score !== null ? (
            <span>clip 1 = {fixed(score)}</span>
          ) : (
            <span className="font-sans">{MODEL_RUNS} runs averaged</span>
          )}
        </Row>
        <ClipsRow math={math} />
      </div>
      <p className="text-2xs text-ink-tertiary">
        No rules on top: they made the model slightly worse.
      </p>
    </div>
  );
}

const SUBSCRIPTS = "₀₁₂₃₄₅₆₇₈₉";

/** 200 → "₂₀₀". */
function subscript(n: number): string {
  return String(n).replace(/\d/g, (d) => SUBSCRIPTS[Number(d)]);
}

/** What the app's model learns from and leans on, the same for every stream. */
function ModelCard() {
  return (
    <div
      className="flex flex-col gap-3 rounded-large bg-surface-panel p-4 sm:p-5"
      data-testid="model-card"
    >
      <p className="text-label font-semibold text-ink-primary">
        What the model learned from
      </p>
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <dt className="font-medium text-ink-primary">Examples</dt>
          <dd className="text-ink-secondary">
            Pieces viewers clipped count as good. Not every great moment gets
            clipped, so the examples are noisy.
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="font-medium text-ink-primary">Streams</dt>
          <dd className="text-ink-secondary">
            Streams from 4 big streamers. A 5th was kept out for the final test.
          </dd>
        </div>
        <div className="flex flex-col gap-1">
          <dt className="font-medium text-ink-primary">Leans on most</dt>
          <dd>
            <ol
              className="flex list-decimal flex-col gap-0.5 pl-5 text-ink-secondary marker:text-ink-tertiary"
              data-testid="strongest-signals"
            >
              {STRONGEST_SIGNALS.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          </dd>
        </div>
      </dl>
    </div>
  );
}

/** The plot's right edge: every interval in `MODEL_ROWS` ends below it. */
const PLOT_MAX = 0.6;
const PLOT_TICKS = [0, 0.2, 0.4, 0.6];
const PLOT_ROW =
  "grid grid-cols-[minmax(0,1fr)_2.5rem] items-center gap-x-3 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_2.5rem]";

function at(fraction: number): string {
  return `${(Math.min(Math.max(fraction, 0), PLOT_MAX) / PLOT_MAX) * 100}%`;
}

/** Biggest clips found per scorer: a dot at the mean, a line across its 95% range. */
function RangePlot() {
  return (
    <figure className="flex flex-col gap-2" data-testid="model-plot">
      <figcaption className="text-2xs text-ink-secondary">
        Biggest clips found, with the range it could plausibly be
      </figcaption>
      <div className="flex flex-col gap-1.5">
        {MODEL_ROWS.map((row) => {
          const app = row.role === "app";
          const { mean, ciLow, ciHigh } = row.topClips;
          const label = `${row.name}: ${wholePercent(mean)}%, range ${wholePercent(ciLow)}–${wholePercent(ciHigh)}%`;
          return (
            <div
              key={row.key}
              className={PLOT_ROW}
              role="img"
              aria-label={label}
              title={label}
            >
              <span
                aria-hidden="true"
                className={`col-span-2 truncate text-2xs sm:col-span-1 ${app ? "font-semibold text-ink-primary" : "text-ink-secondary"}`}
              >
                {row.name}
              </span>
              <span aria-hidden="true" className="relative h-4">
                <span
                  className={`absolute top-1/2 h-0.5 -translate-y-1/2 rounded-full ${app ? "bg-accent" : "bg-ink-tertiary/60"}`}
                  style={{
                    left: at(ciLow),
                    width: `calc(${at(ciHigh)} - ${at(ciLow)})`,
                  }}
                />
                <span
                  className={`absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface-panel ${app ? "bg-accent" : "bg-ink-secondary"}`}
                  style={{ left: at(mean) }}
                />
              </span>
              <span
                aria-hidden="true"
                className="text-right text-2xs text-ink-primary tabular-nums"
              >
                {wholePercent(mean)}%
              </span>
            </div>
          );
        })}
        <div aria-hidden="true" className={PLOT_ROW}>
          <span className="max-sm:hidden" />
          <span className="relative h-4 border-t border-border-subtle text-2xs text-ink-tertiary tabular-nums">
            {PLOT_TICKS.map((t) => (
              <span
                key={t}
                className={`absolute top-0.5 ${t === 0 ? "" : t === PLOT_MAX ? "-translate-x-full" : "-translate-x-1/2"}`}
                style={{ left: at(t) }}
              >
                {wholePercent(t)}%
              </span>
            ))}
          </span>
          <span />
        </div>
      </div>
    </figure>
  );
}

export function UnderTheHood({
  explanation,
}: {
  explanation?: Explanation | null;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const first = explanation?.picks[0] ?? null;
  const math =
    explanation && first && first.peakIndex !== null
      ? pieceMath(explanation.trace, first.peakIndex, explanation.durationS)
      : null;
  const trained = explanation?.trainedModel ?? false;
  // A YouTube video ranked by how often viewers replayed each part (#376): no chat or loudness sum.
  const replayed = explanation?.scoredFrom === "most_replayed";
  const noSignals = explanation?.scoredFrom === "no_signals";
  // The walk needs a sum-of-signals scorer (the fallback's kind) and its saved numbers.
  const walk =
    explanation && scoresAddUpSignals(explanation) && hasSignals(math)
      ? math
      : null;
  const modelScore = first ? (math?.base ?? first.rankScore) : null;

  return (
    <section aria-label="Under the hood" className="flex flex-col gap-4">
      <Button
        variant="secondary"
        size="lg"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="self-start"
      >
        Under the hood
        <ChevronDownIcon
          className={`size-4 text-ink-secondary transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </Button>

      <div id={panelId} hidden={!open} className="flex flex-col gap-4">
        {explanation && (
          <p className="text-sm text-ink-secondary" data-testid="ranked-with">
            This {replayed ? "video" : "stream"} was ranked with{" "}
            {rankedWith(explanation)}.
          </p>
        )}
        {trained && <ModelMath score={modelScore} math={math} />}
        {walk && explanation && <Walkthrough e={explanation} math={walk} />}
        {replayed && (
          <p
            className="rounded-large bg-surface-panel p-4 text-sm text-ink-primary sm:p-5"
            data-testid="score-formula"
          >
            score = how often viewers replayed that part of the video
          </p>
        )}
        {noSignals && (
          <p
            className="rounded-large bg-surface-panel p-4 text-sm text-ink-primary sm:p-5"
            data-testid="score-formula"
          >
            No signal scores: viewer clips were listed in stream order.
          </p>
        )}
        {!trained && !walk && !replayed && !noSignals && (
          <div className="flex flex-col gap-2 rounded-large bg-surface-panel p-4 sm:p-5">
            <p
              className="font-mono text-label text-ink-primary"
              data-testid="score-formula"
            >
              score = chat z + loudness z
            </p>
            <p className="font-mono text-sm text-ink-primary">
              z = (value − average) ÷ spread
            </p>
            <p className="text-2xs text-ink-tertiary">
              Edges, silence and greetings score lower.
            </p>
          </div>
        )}

        <ModelCard />

        <div className="flex flex-col gap-4 rounded-large bg-surface-panel p-4 sm:p-5">
          <p className="text-2xs text-ink-secondary" data-testid="table-scope">
            20 streams from 4 streamers, each scored by models that never saw
            that streamer.
          </p>
          <table className="w-full text-left" data-testid="model-table">
            <colgroup>
              <col />
              <col className="w-[26%] sm:w-[20%]" />
              <col className="w-[24%] sm:w-[18%]" />
            </colgroup>
            <caption className="sr-only">
              Scorers compared on streams they never trained on
            </caption>
            <thead>
              <tr className="text-2xs text-ink-secondary">
                <th scope="col" className="pb-2 font-medium">
                  Scorer
                </th>
                <th scope="col" className="pb-2 text-right font-medium">
                  Top-10 picks viewers also clipped
                </th>
                <th scope="col" className="pb-2 pl-3 text-right font-medium">
                  Biggest clips found
                </th>
              </tr>
            </thead>
            <tbody>
              {MODEL_ROWS.map((row) => (
                <tr key={row.key} className="border-t border-border-subtle">
                  <th scope="row" className="py-2.5 pr-2 align-top font-normal">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm font-medium text-ink-primary">
                        {row.name}
                      </span>
                      {row.role === "app" && (
                        <Badge tone="accent">In the app</Badge>
                      )}
                      {row.role === "fallback" && <Badge>Fallback</Badge>}
                    </span>
                    {row.how && (
                      <span className="block text-2xs text-ink-secondary">
                        {row.how}
                      </span>
                    )}
                  </th>
                  <td className="py-2.5 align-top">
                    <Value estimate={row.hitRate} />
                  </td>
                  <td className="py-2.5 pl-3 align-top">
                    <Value estimate={row.topClips} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <dl className="grid gap-2 text-2xs text-ink-secondary sm:grid-cols-2">
            <div>
              <dt className="font-medium text-ink-primary">
                Top-10 picks viewers also clipped
              </dt>
              <dd>Share of picks viewers clipped too.</dd>
            </div>
            <div>
              <dt className="font-medium text-ink-primary">
                Biggest clips found
              </dt>
              <dd>Share of the 5 most-watched clips found.</dd>
            </div>
          </dl>
          <p className="text-2xs text-ink-secondary" data-testid="table-gap">
            Even random picks often match, so biggest clips shows the real gap.
          </p>
          <RangePlot />
          <p className="text-sm text-ink-secondary" data-testid="model-why">
            The model led on all 4 streamers, but it was picked on these same
            streams, and one streamer gave much of its lead.
          </p>
          <p className="text-sm text-ink-primary" data-testid="held-out">
            In the final test, on the 5th streamer, the fallback found more of
            the biggest clips than the model. So the model isn’t proven better.
          </p>
        </div>
      </div>
    </section>
  );
}
