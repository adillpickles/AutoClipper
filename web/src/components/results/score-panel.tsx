"use client";

// The list row's left column: a big score out of 100 and letter grades for Chat, Audio and
// Viewer clips, each with its one-line reason on hover and keyboard focus.

import { Tooltip } from "@/components/ui/tooltip";
import type { AnalysisWarning, Candidate } from "@/lib/api/types";
import {
  gradesFor,
  gradeTone,
  SCORE_TEXT,
  scoreTone,
  type SignalGrade,
} from "@/lib/score";

/** The colored 0–100 score (grid tiles use it at 18px, the list at 28px). */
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

function GradeRow({
  grade,
  inline,
}: {
  grade: SignalGrade;
  /** In a row (narrow screens): "A Chat" side by side instead of a two-column line. */
  inline: boolean;
}) {
  const tone = SCORE_TEXT[gradeTone(grade.grade)];
  return (
    <li>
      <Tooltip
        side="right"
        content={
          <span className="flex flex-col gap-0.5">
            <span>
              <span className={`font-semibold ${tone}`}>{grade.grade}</span>{" "}
              <span className="font-semibold">{grade.label}</span>
            </span>
            <span className="font-normal text-ink-secondary">
              {grade.reason}
            </span>
          </span>
        }
      >
        <span
          tabIndex={0}
          className={`-mx-1.5 cursor-default items-baseline rounded-control px-1.5 py-0.5 text-sm outline-none hover:bg-surface-control focus-visible:outline-2 focus-visible:outline-focus-ring ${
            inline
              ? "inline-flex gap-1"
              : "grid grid-cols-[1.75rem_minmax(0,1fr)] gap-1"
          }`}
        >
          <span className={`font-semibold tabular-nums ${tone}`}>
            {grade.grade === "–" ? (
              <>
                <span aria-hidden="true">–</span>
                <span className="sr-only">no grade</span>
              </>
            ) : (
              grade.grade
            )}
          </span>
          <span
            className={`truncate text-ink-secondary ${inline ? "" : "text-right"}`}
          >
            {grade.label}
          </span>
          <span className="sr-only">: {grade.reason}</span>
        </span>
      </Tooltip>
    </li>
  );
}

/** "92 /100" with the three grades under it. */
export function ScorePanel({
  candidate,
  score,
  warnings = [],
  layout = "column",
}: {
  candidate: Candidate;
  score: number;
  /** The result's warnings (a missing chat replay changes the Chat grade's reason). */
  warnings?: readonly Pick<AnalysisWarning, "code">[];
  /** A column (desktop list) or a row (narrow screens). */
  layout?: "column" | "row";
}) {
  const grades = gradesFor(candidate, warnings);
  return (
    <div
      className={`flex shrink-0 gap-2 ${
        layout === "row"
          ? "flex-row items-center gap-4"
          : "w-28 flex-col items-stretch"
      }`}
    >
      <p className="flex items-baseline gap-0.5">
        <ScoreValue value={score} size="lg" />
        <span className="text-2xs font-medium text-ink-secondary">/100</span>
      </p>
      <ul
        aria-label="Grades"
        className={
          layout === "row" ? "flex flex-wrap gap-x-2" : "flex flex-col"
        }
      >
        {grades.map((grade) => (
          <GradeRow
            key={grade.family}
            grade={grade}
            inline={layout === "row"}
          />
        ))}
      </ul>
    </div>
  );
}
