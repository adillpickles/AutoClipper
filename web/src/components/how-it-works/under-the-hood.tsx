"use client";

// "Under the hood" on `/how-it-works` (#354), collapsed by default: one real piece walked from
// its measured chat and loudness to its rank, next to the formula; the ranking rules in one
// line; and one table comparing the scorers on held-out streams. The table's numbers live in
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
  decibels,
  factorWords,
  fixed,
  hasSignals,
  pieceMath,
  type PieceMath,
  roundedSum,
  ruleWords,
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
  return n < 0 ? `(${fixed(n, decimals)})` : fixed(n, decimals);
}

function zLine(signal: SignalMath, decimals: number): string {
  if (signal.value === null || signal.z === null)
    return "no reading, counts as 0";
  return `(${fixed(signal.value, decimals)} − ${paren(signal.mean, decimals)}) ÷ ${fixed(signal.std, decimals)} = ${fixed(signal.z)}`;
}

function Row({
  label,
  formula,
  children,
}: {
  label: string;
  formula: string;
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

/** Clip 1's piece, end to end: measured → z-scores → score → rules → rank. */
function Walkthrough({ e, math }: { e: Explanation; math: PieceMath }) {
  const parts: number[] = [];
  const names: string[] = [];
  if (math.chat && e.scoredFrom !== "voice") {
    parts.push(math.chat.z ?? 0);
    names.push("chat z");
  }
  if (math.loudness && e.scoredFrom !== "chat") {
    parts.push(math.loudness.z ?? 0);
    names.push("loudness z");
  }
  const sum = roundedSum(parts, math.base);
  const rule = math.rule;

  return (
    <div
      className="flex flex-col gap-3 rounded-large bg-surface-panel p-4 sm:p-5"
      data-testid="walkthrough"
    >
      <p className="text-label font-semibold text-ink-primary">
        Clip 1, one piece at a time
      </p>
      <div className="flex flex-col">
        <Row label="Measured" formula="in its 10 seconds">
          {math.chat?.value != null && (
            <span>chat {fixed(math.chat.value)} messages/s</span>
          )}
          {math.loudness?.value != null && (
            <span>
              loudness {fixed(math.loudness.value, 3)}, about{" "}
              {decibels(math.loudness.value)}
            </span>
          )}
        </Row>
        <Row label="z-score" formula="(piece − stream average) ÷ stream spread">
          {math.chat && <span>chat {zLine(math.chat, 2)}</span>}
          {math.loudness && <span>loudness {zLine(math.loudness, 3)}</span>}
        </Row>
        <Row label="Score" formula={names.join(" + ")}>
          <span>
            {sum.parts.join(" + ")} = {sum.total}
          </span>
        </Row>
        <Row
          label="Rules"
          formula={
            rule
              ? "middle + share × (score − middle)"
              : "lower only busy-looking pieces"
          }
        >
          {rule ? (
            <>
              <span>
                {paren(rule.median)} + {fixed(rule.factor)} × (
                {fixed(math.base)} − {paren(rule.median)}) = {fixed(math.final)}
              </span>
              <span className="font-sans text-2xs text-ink-secondary">
                {ruleWords(rule.flags)}: kept {factorWords(rule.factor)} its
                lift
              </span>
            </>
          ) : (
            <span>none applied: {sum.total}</span>
          )}
        </Row>
        <Row label="Rank" formula="highest score first">
          <span>clip 1</span>
        </Row>
      </div>
      <p className="text-2xs text-ink-tertiary">
        A z-score counts how many usual spreads a piece sits above the stream’s
        average.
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
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-3 rounded-large bg-surface-panel p-4 sm:p-5">
            <p
              className="font-mono text-label text-ink-primary"
              data-testid="score-formula"
            >
              score = chat z + loudness z
            </p>
            <p className="font-mono text-sm text-ink-primary">
              z = (piece − stream average) ÷ stream spread
            </p>
            <p className="text-sm text-ink-secondary">
              A z of 2 means far busier, or louder, than this stream usually is.
            </p>
          </div>
          <div className="flex flex-col gap-3 rounded-large bg-surface-panel p-4 sm:p-5">
            <p className="text-sm text-ink-primary">
              Chat is messages per second. Loudness is the piece’s loudest
              moment.
            </p>
            <p className="text-sm text-ink-secondary">
              Pieces at the very start or end, in silence, or full of greetings
              score lower.
            </p>
          </div>
        </div>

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
                      {row.appBasis && (
                        <Badge tone="accent">The app builds on this</Badge>
                      )}
                    </span>
                    <span className="text-2xs text-ink-secondary">
                      {row.how}
                    </span>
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
          <p className="mt-3 text-2xs text-ink-tertiary">
            Five streams from one streamer. The trained models edge ahead, but
            not clearly yet.
          </p>
          <dl className="mt-3 grid gap-2 text-2xs text-ink-secondary sm:grid-cols-2">
            <div>
              <dt className="font-medium text-ink-primary">
                Top-10 picks viewers also clipped
              </dt>
              <dd>Of each stream’s 10 picks, how many viewers clipped too.</dd>
            </div>
            <div>
              <dt className="font-medium text-ink-primary">
                Biggest clips found
              </dt>
              <dd>
                Of the 5 most-watched viewer clips, how many the picks found.
              </dd>
            </div>
          </dl>
          <p
            className="mt-3 text-2xs text-ink-secondary"
            data-testid="table-gap"
          >
            Viewers clip a lot, so even random picks often match. Biggest clips
            found shows the real gap.
          </p>
          <p
            className="mt-3 text-2xs text-ink-secondary"
            data-testid="model-why"
          >
            Logistic regression finds more big clips here, but five streams is
            little data.
          </p>
        </div>

        <p className="text-sm text-ink-secondary">
          The app uses chat + loudness plus its ranking rules. A trained model
          is next.
        </p>
      </div>
    </section>
  );
}
