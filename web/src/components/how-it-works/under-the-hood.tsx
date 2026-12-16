"use client";

// "Under the hood" on `/how-it-works` (#354), collapsed by default: the math view. Clip 1's
// piece as formulas with its real numbers, and one table comparing the scorers on held-out
// streams. The main page stays the plain, visual view. The table's numbers live in
// `@/lib/how-it-works-data` (from `experiments/`).

import { useId, useState, type ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChevronDownIcon } from "@/components/ui/icons";
import type { Explanation } from "@/lib/how-it-works";
import {
  MODEL_ROWS,
  wholePercent,
  type Estimate,
} from "@/lib/how-it-works-data";
import {
  fixed,
  hasSignals,
  pieceMath,
  type PieceMath,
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

/** Clip 1's piece as math, in the same points as its steps: readings → points → score → rules. */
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
              − {paren(rule.median)}) = {fixed(math.final)}
            </span>
          ) : (
            <span>none here</span>
          )}
        </Row>
      </div>
      <p className="text-2xs text-ink-tertiary">
        Points are z-scores: usual is the average, swing its standard deviation.
        Voice readings are loudest levels, 0 to 1.
      </p>
    </div>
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
  // The walk needs the shipped kind of scorer (a sum of signals) and its saved numbers.
  const walk =
    explanation &&
    !explanation.trainedModel &&
    explanation.scoredFrom !== "random" &&
    hasSignals(math)
      ? math
      : null;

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
        {walk && explanation && <Walkthrough e={explanation} math={walk} />}
        {!walk && (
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

        <div className="rounded-large bg-surface-panel p-4 sm:p-5">
          <table className="w-full text-left" data-testid="model-table">
            <colgroup>
              <col />
              <col className="w-[28%] sm:w-[22%]" />
              <col className="w-[24%] sm:w-[18%]" />
            </colgroup>
            <caption className="sr-only">
              Scorers compared on held-out streams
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
                      {/* Only while the rules ranked the stream shown; with the model (#47)
                          they are the app's fallback. */}
                      {row.appBasis && !explanation?.trainedModel && (
                        <Badge tone="accent">In the app</Badge>
                      )}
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
          <dl className="mt-3 grid gap-2 text-2xs text-ink-secondary sm:grid-cols-2">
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
          <p
            className="mt-3 text-2xs text-ink-secondary"
            data-testid="table-gap"
          >
            Even random picks often match, so biggest clips shows the real gap.
          </p>
          <p
            className="mt-3 text-2xs text-ink-secondary"
            data-testid="model-why"
          >
            Logistic regression leads here, but five streams from one streamer
            is little data.
          </p>
        </div>

        <p className="text-sm text-ink-secondary" data-testid="model-now">
          {
            "In a larger test (20 streams from 4 streamers), LightGBM averaged over 5 runs found 45% of the biggest clips, against 26% for chat + loudness with the app's rules."
          }
          {explanation?.trainedModel && " The app ranked this stream with it."}
          {
            " On one more streamer, kept for a final test, the rules found more, so the model isn't proven better."
          }
        </p>
      </div>
    </section>
  );
}
