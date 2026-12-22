"use client";

// The step-by-step for one clip on `/how-it-works` (#354): its peak's readings turned into points
// and a score (one picture), the rules that touched it, its rank and its 0 to 100 number. Every
// number is one the result saved; the bars and the ladder carry most of it, so the words stay short.

import { useEffect, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { CloseIcon } from "@/components/ui/icons";
import { formatTime } from "@/lib/format";
import {
  pickWhy,
  scoresAddUpSignals,
  type ClipPick,
  type Explanation,
} from "@/lib/how-it-works";
import {
  factorWords,
  fixed,
  hasSignals,
  pieceMath,
  ruleWords,
  scoreLadder,
  type PieceMath,
} from "@/lib/how-it-works-math";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import { GradePicture } from "./grade-picture";
import { ModelScore } from "./model-score";
import { PointsBars } from "./points-bars";

interface Step {
  key: string;
  title: string;
  body: ReactNode;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The picks' scores as bars, best first, with this clip's bar lit. */
function Ladder({
  picks,
  rank,
  fromLowest,
}: {
  picks: readonly ClipPick[];
  rank: number;
  /** Start the bars at the lowest clip instead of 0, for scores that are all close to 1. */
  fromLowest: boolean;
}) {
  const ladder = scoreLadder(picks);
  const max = Math.max(...ladder.map((l) => l.score));
  const lowest = Math.min(...ladder.map((l) => l.score));
  const min = fromLowest ? lowest : Math.min(0, lowest);
  // On a phone, this many ranks side by side would run together: only this clip's is shown.
  const crowded = ladder.length > 13;
  const height = (s: number) =>
    max > min ? 12 + ((s - min) / (max - min)) * 36 : 48;
  return (
    <span
      aria-hidden="true"
      className={`flex items-end ${ladder.length > 10 ? "gap-0.5" : "gap-1"}`}
    >
      {ladder.map((l) => (
        <span
          key={l.rank}
          className="flex max-w-6 min-w-0 flex-1 flex-col items-center gap-1"
        >
          <span
            className={`w-full rounded-t-[3px] ${l.rank === rank ? "bg-accent" : "bg-surface-elevated"}`}
            style={{ height: height(l.score) }}
          />
          <span
            className={`text-2xs tabular-nums ${l.rank === rank ? "font-semibold text-ink-primary" : crowded ? "text-ink-tertiary max-sm:invisible" : "text-ink-tertiary"}`}
          >
            {l.rank}
          </span>
        </span>
      ))}
    </span>
  );
}

/** Whether the points picture explains this result's score: a sum of the saved signals. */
function pointsExplain(
  e: Explanation,
  math: PieceMath | null,
): math is PieceMath {
  return scoresAddUpSignals(e) && hasSignals(math);
}

/** The score in words, for scores that aren't a sum of the saved signals. */
function scoreLine(
  e: Explanation,
  pick: ClipPick,
  math: PieceMath | null,
): string {
  if (e.scoredFrom === "random")
    return `A random score: ${fixed(pick.rankScore)}.`;
  if (e.scoredFrom === "most_replayed")
    return `How often YouTube viewers replayed it: ${fixed(pick.rankScore)} (1 is the most replayed part).`;
  if (e.scoredFrom === "no_signals")
    return "No chat or audio was available; listed in stream order from viewer clips.";
  if (e.trainedModel)
    return `A trained model scored it ${fixed(math?.base ?? pick.rankScore)}.`;
  return `It scored ${fixed(pick.rankScore)}.`;
}

/** "3.30 → 4.50", with true minus signs. */
function change(from: number, to: number): string {
  return `${fixed(from)} → ${fixed(to)}`.replaceAll("-", "−");
}

/** The rules that touched this clip, or `null`. */
function ruleLine(math: PieceMath | null): string | null {
  return math?.rule
    ? `${capital(ruleWords(math.rule.flags))}: kept ${factorWords(math.rule.factor)} its lift, ${change(math.base, math.ruled)}.`
    : null;
}

/** What viewer clips did for this clip, or `null` when nobody clipped it. */
function clipLine(pick: ClipPick, math: PieceMath | null): string | null {
  if (math && math.clips > 0)
    return `Viewers clipped it: ${change(math.ruled, math.final)}.`;
  if (pick.source === "both") return "Viewers clipped it too.";
  if (pick.source === "viewer_clips")
    return "Added because viewers clipped it.";
  return null;
}

function rankLine(rank: number, scoredFrom: Explanation["scoredFrom"]): string {
  if (scoredFrom === "no_signals") {
    return rank === 1
      ? "#1: first in stream order"
      : `#${rank}: later in stream order`;
  }
  if (rank === 1) return "#1: highest score";
  const higher = rank - 1;
  return `#${rank}: ${higher} scored higher`;
}

/** The steps for one clip, from what the result saved. */
export function clipSteps(e: Explanation, pick: ClipPick): Step[] {
  const math = pieceMath(e.trace, pick.peakIndex ?? -1, e.durationS);
  const steps: Step[] = [];
  // Today's model: its score and the viewer clips' points are one picture.
  const modelMath = e.model?.scoreIsShare ? math : null;
  if (pointsExplain(e, math)) {
    steps.push({
      key: "points",
      title: `Peak ${formatTime(math.startS)} vs the stream`,
      body: <PointsBars e={e} math={math} />,
    });
  } else {
    steps.push({
      key: "moment",
      title: `At ${formatTime(pick.startS)}`,
      body: `${pickWhy(pick, e.scoredFrom)}.`,
    });
    steps.push({
      key: "score",
      title: "Score",
      body: modelMath ? (
        <ModelScore e={e} math={modelMath} pick={pick} />
      ) : (
        scoreLine(e, pick, math)
      ),
    });
  }
  const rule = ruleLine(math);
  if (rule) steps.push({ key: "rules", title: "Rules", body: rule });
  const clips = clipLine(pick, math);
  if (clips && !modelMath)
    steps.push({ key: "clips", title: "Viewer clips", body: clips });
  steps.push({
    key: "rank",
    title: rankLine(pick.rank, e.scoredFrom),
    body: (
      <Ladder
        picks={e.picks}
        rank={pick.rank}
        fromLowest={e.model?.scoreIsShare ?? false}
      />
    ),
  });
  if (pick.displayScore !== null) {
    steps.push({
      key: "number",
      title: `${pick.displayScore} out of 100`,
      body: <GradePicture e={e} pick={pick} />,
    });
  }
  return steps;
}

export function ClipExplainer({
  explanation,
  pick,
  onClose,
}: {
  explanation: Explanation;
  pick: ClipPick;
  onClose: () => void;
}) {
  const reduced = usePrefersReducedMotion();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const steps = clipSteps(explanation, pick);

  return (
    <section
      aria-label={`How clip ${pick.rank} was picked`}
      className="flex flex-col gap-3 rounded-large bg-surface-panel p-4 sm:p-5"
      data-testid="clip-explainer"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-label font-semibold text-ink-primary">
          Clip {pick.rank} · {formatTime(pick.startS)}
        </p>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Close the steps"
          onClick={onClose}
        >
          <CloseIcon className="size-4" />
        </Button>
      </div>
      <ol className="flex flex-col gap-3">
        {steps.map((step, i) => (
          <li
            key={step.key}
            className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 ease-out"
            style={{
              opacity: shown || reduced ? 1 : 0,
              transform: shown || reduced ? "none" : "translateY(6px)",
              transition: reduced
                ? "none"
                : `opacity 260ms ${i * 90}ms, transform 260ms ${i * 90}ms`,
            }}
          >
            <span
              aria-hidden="true"
              className="flex size-6 items-center justify-center rounded-full bg-surface-control text-2xs font-semibold text-ink-secondary"
            >
              {i + 1}
            </span>
            <span className="flex min-w-0 flex-col gap-1.5">
              <span className="text-sm font-medium text-ink-primary">
                {step.title}
              </span>
              <span className="text-sm text-ink-secondary">{step.body}</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
