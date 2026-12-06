"use client";

// "Under the hood" on `/how-it-works` (#354), collapsed by default: the score formula, the
// ranking rules in one line, and one table comparing the scorers on held-out streams. The
// numbers live in `@/lib/how-it-works-data` (from `experiments/`).

import { useId, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { FOCUS_RING } from "@/components/ui/button";
import { ChevronDownIcon } from "@/components/ui/icons";
import {
  MODEL_ROWS,
  wholePercent,
  type Estimate,
} from "@/lib/how-it-works-data";

function Value({ estimate }: { estimate: Estimate }) {
  return (
    <span className="block text-right text-sm font-medium text-ink-primary tabular-nums">
      {wholePercent(estimate.mean)}%
    </span>
  );
}

export function UnderTheHood() {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  return (
    <section aria-label="Under the hood" className="flex flex-col gap-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className={`flex min-h-11 w-full items-center justify-between gap-3 rounded-large bg-surface-panel px-4 text-left sm:px-5 ${FOCUS_RING}`}
      >
        <span className="text-base font-semibold text-ink-primary">
          Under the hood
        </span>
        <ChevronDownIcon
          className={`size-4 text-ink-secondary transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>

      <div id={panelId} hidden={!open} className="flex flex-col gap-4">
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
        </div>

        <p className="text-sm text-ink-secondary">
          The app uses chat + loudness plus its ranking rules. A trained model
          is next.
        </p>
      </div>
    </section>
  );
}
