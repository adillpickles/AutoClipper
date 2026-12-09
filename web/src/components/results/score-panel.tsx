"use client";

// A clip's score and grades: the colored 0–100 score as plain text (the timeline's list), as a
// ring in a cover's corner (grid tiles, list players) or beside the grades (the pop-up), and the
// letter grades for Chat, Audio and Viewer clips, always all three, with their one-line notes.
// Scores and grades come from `lib/score.ts`; nothing here decides them.

import { useEffect, useRef } from "react";

import { Tooltip } from "@/components/ui/tooltip";
import {
  gradeTone,
  SCORE_TEXT,
  scoreTone,
  type Grade,
  type ScoreTone,
  type SignalGrade,
} from "@/lib/score";

/** The colored 0–100 score (the timeline's moment list). */
export function ScoreValue({
  value,
  size = "md",
  className = "",
}: {
  value: number;
  size?: "md" | "lg";
  className?: string;
}) {
  return (
    <span
      className={`font-bold tabular-nums ${SCORE_TEXT[scoreTone(value)]} ${
        size === "lg" ? "text-[1.75rem] leading-8" : "text-lg leading-6"
      } ${className}`}
    >
      <span className="sr-only">Score</span> {value}
      {size === "md" && (
        <>
          {" "}
          <span className="sr-only">out of 100</span>
        </>
      )}
    </span>
  );
}

const RING_STROKE: Record<ScoreTone, string> = {
  high: "stroke-score-high",
  mid: "stroke-score-mid",
  low: "stroke-score-low",
};

/** How long the ring takes to fill when it appears, and the app's ease-out curve. */
const RING_FILL = { duration: 700, easing: "cubic-bezier(0.16, 1, 0.3, 1)" };

/**
 * The score as a ring filled to its value, with the number inside. `sm` sits on a dark disc in
 * a cover's corner; `lg` stands beside the grades in the pop-up. The ring fills in from empty
 * when it appears (a Web Animation, so the drawn value is always the real one; skipped under
 * reduced motion and where the browser can't animate).
 */
export function ScoreRing({
  value,
  size = "sm",
  label = "Score",
  className = "",
}: {
  value: number;
  size?: "sm" | "lg";
  /** Read before the number (`scoreMeaning`): "Score", or "Model rating" for a trained model. */
  label?: string;
  className?: string;
}) {
  const tone = scoreTone(value);
  const filled = Math.min(100, Math.max(0, value));
  const large = size === "lg";
  const arcRef = useRef<SVGCircleElement | null>(null);
  useEffect(() => {
    const arc = arcRef.current;
    if (!arc || typeof arc.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const animation = arc.animate(
      [{ strokeDashoffset: 100 }, { strokeDashoffset: 100 - filled }],
      RING_FILL,
    );
    return () => animation.cancel();
  }, [filled]);
  return (
    <span
      data-testid="score-ring"
      className={`relative inline-flex shrink-0 items-center justify-center rounded-full ${
        large
          ? "size-16"
          : "size-9 bg-black/70 shadow-[0_0_0_1px_rgb(255_255_255/0.08)] backdrop-blur-sm"
      } ${className}`}
    >
      <svg
        viewBox="0 0 36 36"
        aria-hidden="true"
        className={`absolute -rotate-90 ${large ? "inset-0 size-full" : "inset-0.5 size-8"}`}
      >
        <circle
          cx="18"
          cy="18"
          r="15.5"
          fill="none"
          strokeWidth={large ? 2.5 : 3}
          className="stroke-white/12"
        />
        <circle
          ref={arcRef}
          cx="18"
          cy="18"
          r="15.5"
          fill="none"
          pathLength={100}
          strokeWidth={large ? 2.5 : 3}
          strokeLinecap="round"
          strokeDasharray="100"
          strokeDashoffset={100 - filled}
          className={RING_STROKE[tone]}
        />
      </svg>
      <span
        className={`relative font-bold tabular-nums ${
          large
            ? `text-[1.375rem] leading-none ${SCORE_TEXT[tone]}`
            : "text-[0.8125rem] leading-none text-white"
        }`}
      >
        <span className="sr-only">{label}</span> {value}{" "}
        <span className="sr-only">out of 100</span>
      </span>
    </span>
  );
}

const GRADE_TILE: Record<ScoreTone | "none", string> = {
  high: "bg-score-high/14 text-score-high",
  mid: "bg-score-mid/14 text-score-mid",
  low: "bg-score-low/14 text-score-low",
  none: "border border-dashed border-border-strong text-ink-tertiary",
};

/** A grade's letter on a small tinted square; "–" (not available) is dashed and quiet. */
export function GradeLetter({
  grade,
  size = "md",
}: {
  grade: Grade;
  size?: "sm" | "md";
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-control font-bold tabular-nums ${
        size === "sm" ? "h-5 min-w-5 px-1 text-2xs" : "h-7 min-w-7 px-1 text-sm"
      } ${GRADE_TILE[gradeTone(grade)]}`}
    >
      {grade === "–" ? (
        <>
          <span aria-hidden="true">–</span>
          <span className="sr-only">not available</span>
        </>
      ) : (
        grade
      )}
    </span>
  );
}

/**
 * Chat, Audio and Viewer clips, always all three. `notes` (the pop-up) puts each grade's
 * one-line note under its name; `chips` (the list) keeps them to one row of small chips with
 * the note on hover and keyboard focus, and for screen readers.
 */
export function GradeList({
  grades,
  variant = "notes",
  className = "",
}: {
  grades: readonly SignalGrade[];
  variant?: "notes" | "chips";
  className?: string;
}) {
  if (variant === "chips") {
    return (
      <ul
        aria-label="Grades"
        className={`flex flex-wrap items-center gap-1.5 ${className}`}
      >
        {grades.map((grade) => (
          <li key={grade.family}>
            <Tooltip
              side="bottom"
              content={
                <span className="flex max-w-64 flex-col gap-0.5">
                  <span className="font-semibold">{grade.label}</span>
                  <span className="font-normal text-ink-secondary">
                    {grade.reason}
                  </span>
                </span>
              }
            >
              <span
                tabIndex={0}
                data-grade={grade.grade}
                className="inline-flex h-7 cursor-default items-center gap-1.5 rounded-pill bg-surface-control py-1 pr-2.5 pl-1 text-sm text-ink-secondary outline-none hover:bg-surface-elevated focus-visible:outline-2 focus-visible:outline-focus-ring"
              >
                <GradeLetter grade={grade.grade} size="sm" />
                <span>{grade.label}</span>
                <span className="sr-only">: {grade.reason}</span>
              </span>
            </Tooltip>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <ul
      aria-label="Grades"
      className={`flex min-w-0 flex-col gap-2.5 ${className}`}
    >
      {grades.map((grade) => (
        <li
          key={grade.family}
          data-grade={grade.grade}
          className="flex min-w-0 items-start gap-2.5"
        >
          <GradeLetter grade={grade.grade} />
          <span className="flex min-w-0 flex-col">
            <span className="text-sm leading-5 font-medium text-ink-primary">
              {grade.label}
              <span className="sr-only">:</span>
            </span>
            <span className="text-sm leading-5 text-pretty break-words text-ink-secondary">
              {grade.reason}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}
