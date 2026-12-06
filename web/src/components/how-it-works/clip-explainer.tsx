"use client";

// The step-by-step for one clip on `/how-it-works` (#354): its chat and voice at that moment,
// how each compares with the rest of the stream, how they add up to its score, what the ranking
// rules did, and why it got its rank. Every number is one the result saved.

import { useEffect, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { CloseIcon } from "@/components/ui/icons";
import { formatTime } from "@/lib/format";
import { pickWhy, type ClipPick, type Explanation } from "@/lib/how-it-works";
import {
  decibels,
  factorWords,
  fixed,
  hasSignals,
  levelWords,
  pieceMath,
  ruleWords,
  scoreLadder,
  type PieceMath,
  type SignalMath,
} from "@/lib/how-it-works-math";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import { ClipSum } from "./clip-sum";

interface Step {
  key: string;
  title: string;
  body: ReactNode;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function chatRate(value: number): string {
  return `${fixed(value, value < 10 ? 1 : 0)}/s`;
}

/** A bar from the middle: how far a z sits above (right) or below (left) normal. */
function ZBar({ z, tone }: { z: number | null; tone: "signal" | "loudness" }) {
  const reach = z === null ? 0 : Math.max(-1, Math.min(1, z / 4));
  const color = tone === "signal" ? "bg-signal" : "bg-loudness";
  return (
    <span
      aria-hidden="true"
      className="relative block h-2 w-full rounded-full bg-surface-control"
    >
      <span className="absolute inset-y-0 left-1/2 w-px bg-border-strong" />
      <span
        className={`absolute inset-y-0 rounded-full ${color}`}
        style={
          reach >= 0
            ? { left: "50%", width: `${reach * 50}%` }
            : { right: "50%", width: `${-reach * 50}%` }
        }
      />
    </span>
  );
}

function Compared({
  label,
  signal,
  kind,
  here,
  usual,
}: {
  label: string;
  signal: SignalMath;
  kind: "chat" | "voice";
  here: string;
  usual: string;
}) {
  return (
    <span className="flex flex-col gap-1">
      <span className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-sm text-ink-primary">
          {label}:{" "}
          {signal.z === null
            ? "no reading, so it counts as 0"
            : levelWords(signal.z, kind)}
        </span>
        <span className="text-2xs text-ink-tertiary tabular-nums">
          {here} vs {usual}
        </span>
      </span>
      <ZBar z={signal.z} tone={kind === "chat" ? "signal" : "loudness"} />
    </span>
  );
}

/** The picks' scores as bars, best first, with this clip's bar lit. */
function Ladder({ picks, rank }: { picks: readonly ClipPick[]; rank: number }) {
  const ladder = scoreLadder(picks);
  const max = Math.max(...ladder.map((l) => l.score));
  const min = Math.min(0, ...ladder.map((l) => l.score));
  const height = (s: number) =>
    max > min ? 12 + ((s - min) / (max - min)) * 36 : 48;
  return (
    <span aria-hidden="true" className="flex items-end gap-1">
      {ladder.map((l) => (
        <span key={l.rank} className="flex w-6 flex-col items-center gap-1">
          <span
            className={`w-full rounded-t-[3px] ${l.rank === rank ? "bg-accent" : "bg-surface-elevated"}`}
            style={{ height: height(l.score) }}
          />
          <span
            className={`text-2xs tabular-nums ${l.rank === rank ? "font-semibold text-ink-primary" : "text-ink-tertiary"}`}
          >
            {l.rank}
          </span>
        </span>
      ))}
    </span>
  );
}

function scoreStep(
  e: Explanation,
  pick: ClipPick,
  math: PieceMath | null,
): Step {
  const title = "The score";
  if (e.scoredFrom === "random") {
    return {
      key: "score",
      title,
      body: `A random score: ${fixed(pick.rankScore)}.`,
    };
  }
  if (e.trainedModel || !hasSignals(math)) {
    return {
      key: "score",
      title,
      body: e.trainedModel
        ? `A trained model scored it ${fixed(math?.base ?? pick.rankScore)}.`
        : `It scored ${fixed(pick.rankScore)}.`,
    };
  }
  return {
    key: "score",
    title,
    body: (
      <span className="flex flex-col gap-2">
        {e.scoredFrom === "chat_and_voice" && (
          <span>Its two numbers add up.</span>
        )}
        <ClipSum e={e} math={math} />
      </span>
    ),
  };
}

function ruleLines(
  e: Explanation,
  pick: ClipPick,
  math: PieceMath | null,
): string[] {
  const lines: string[] = [];
  if (math?.rule) {
    lines.push(
      `${capital(ruleWords(math.rule.flags))}, so it kept ${factorWords(math.rule.factor)} its lift: ${fixed(math.base)} → ${fixed(math.final)}.`,
    );
  } else if (e.trace?.rules_applied) {
    lines.push("No rule lowered it.");
  }
  if (pick.spaced) {
    lines.push(
      `No higher clip within ${e.minGapS === 60 ? "a minute" : `${e.minGapS} seconds`}.`,
    );
  }
  if (pick.source === "both") lines.push("Viewers clipped this moment too.");
  if (pick.source === "viewer_clips")
    lines.push("Added because viewers clipped it.");
  return lines;
}

function rankLine(rank: number): string {
  if (rank === 1) return "#1: the highest score of all.";
  const higher = rank - 1;
  return `#${rank}: ${higher} ${higher === 1 ? "clip" : "clips"} scored higher.`;
}

/** The steps for one clip, from what the result saved. */
export function clipSteps(e: Explanation, pick: ClipPick): Step[] {
  const math = pieceMath(e.trace, pick.peakIndex ?? -1, e.durationS);
  const steps: Step[] = [];
  if (hasSignals(math)) {
    const bits: string[] = [];
    if (math.chat && math.chat.value !== null)
      bits.push(`chat ${chatRate(math.chat.value)}`);
    if (math.loudness)
      bits.push(`voice ${decibels(math.loudness.value)} at its loudest`);
    steps.push({
      key: "moment",
      title: `Its peak, ${formatTime(math.startS)}`,
      body: `${capital(bits.join(", "))}.`,
    });
    steps.push({
      key: "compared",
      title: "Compared with this stream",
      body: (
        <span className="flex flex-col gap-2.5">
          {math.chat && (
            <Compared
              label="Chat"
              signal={math.chat}
              kind="chat"
              here={
                math.chat.value === null ? "no chat" : chatRate(math.chat.value)
              }
              usual={chatRate(math.chat.mean)}
            />
          )}
          {math.loudness && (
            <Compared
              label="Voice"
              signal={math.loudness}
              kind="voice"
              here={decibels(math.loudness.value)}
              usual={decibels(math.loudness.mean)}
            />
          )}
        </span>
      ),
    });
  } else {
    steps.push({
      key: "moment",
      title: `At ${formatTime(pick.startS)}`,
      body: `${pickWhy(pick)}.`,
    });
  }
  steps.push(scoreStep(e, pick, math));
  const rules = ruleLines(e, pick, math);
  if (rules.length > 0) {
    steps.push({
      key: "rules",
      title: "The ranking rules",
      body: (
        <span className="flex flex-col gap-1">
          {rules.map((line) => (
            <span key={line}>{line}</span>
          ))}
        </span>
      ),
    });
  }
  steps.push({
    key: "rank",
    title: rankLine(pick.rank),
    body: (
      <span className="flex flex-col gap-2">
        <Ladder picks={e.picks} rank={pick.rank} />
        <span>Clips go by score, not by time.</span>
      </span>
    ),
  });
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
