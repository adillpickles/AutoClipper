// The five steps of an analysis as a rail (#307): finished steps ticked, the current one
// marked and animated with what it's doing and its bar, later ones quiet, and a failed one in
// red. The current step's activity carries `data-testid="job-step"`.

import { useState } from "react";
import type { ComponentType } from "react";

import { CheckIcon, CloseIcon, type IconProps } from "@/components/ui/icons";
import type { AnalysisWarning } from "@/lib/api/types";

import { MOTION } from "./motion";
import "./progress.css";
import { STEP_ICONS } from "./step-icons";
import {
  lowerFirst,
  stepPercent,
  STEPS,
  stepWarning,
  type StepKey,
  type StepStatus,
} from "./steps";

export interface ProgressStep {
  key: string;
  label: string;
  /** What the step covers, shown while it isn't the current one. */
  about: string;
  icon: ComponentType<IconProps>;
}

export interface StepListProps {
  statuses: readonly StepStatus[];
  /** What the current (or failed) step is doing. */
  activity: string | null;
  /** The measured share of the current step, 0–1, or null. */
  fraction: number | null;
  /** Degradations found so far; a finished step they belong to says so. */
  warnings?: readonly AnalysisWarning[];
  /** Overrides of what a step covers (the Render step follows the job's outputs). */
  about?: Partial<Record<string, string>>;
  /** Whether the job analyzes a YouTube video (for step warning wording). */
  youtube?: boolean;
  animated: boolean;
  /** The steps to draw; the analysis's five steps by default. */
  steps?: readonly ProgressStep[];
  /** Accessible name of the list (`Analysis steps` by default). */
  label?: string;
  /** Draw the current step's own bar and percentage (on unless a view shows one bar). */
  showBar?: boolean;
  showPercent?: boolean;
  /** `data-testid` of the current step's description (`job-step` by default). */
  currentTestId?: string;
}

const DEFAULT_STEPS: readonly ProgressStep[] = STEPS.map((step) => ({
  ...step,
  icon: STEP_ICONS[step.key],
}));

const STATUS_WORD: Record<StepStatus, string> = {
  done: "done",
  current: "in progress",
  failed: "failed",
  upcoming: "not started",
  skipped: "skipped",
};

export function StepList({
  statuses,
  activity,
  fraction,
  warnings = [],
  about,
  youtube = false,
  animated,
  steps = DEFAULT_STEPS,
  label = "Analysis steps",
  showBar = true,
  showPercent = true,
  currentTestId = "job-step",
}: StepListProps) {
  const currentIndex = statuses.indexOf("current");
  const shownPercent = useNeverBack(
    currentIndex,
    currentIndex >= 0 && fraction !== null ? stepPercent(fraction) : null,
  );
  return (
    <ol role="list" aria-label={label} className="flex flex-col">
      {steps.map((step, i) => {
        const status = statuses[i] ?? "upcoming";
        const warning =
          status === "done"
            ? stepWarning(step.key as StepKey, warnings, { youtube })
            : null;
        const live = status === "current" || status === "failed";
        const doing = activity ?? step.about;
        const description =
          status === "failed"
            ? `Stopped while ${lowerFirst(doing)}`
            : live
              ? doing
              : (warning ?? about?.[step.key] ?? step.about);
        const percent =
          status === "current" && showPercent ? shownPercent : null;
        const last = i === steps.length - 1;
        return (
          <li
            key={step.key}
            aria-current={status === "current" ? "step" : undefined}
            className={`relative flex gap-4 ${last ? "" : "pb-6"}`}
          >
            {!last && (
              <span
                aria-hidden="true"
                className={`absolute top-[2.375rem] bottom-1 left-[15px] w-0.5 rounded-pill ${
                  status === "done" ? "bg-status-done/50" : "bg-border-strong"
                }`}
              />
            )}
            <StepNode
              key={`${status}-${warning ? "warn" : ""}`}
              step={step}
              status={status}
              warned={warning !== null}
              order={i}
              animated={animated}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1.5">
              <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <span
                  className={`w-16 shrink-0 text-label font-semibold ${LABEL_TEXT[status]}`}
                >
                  {step.label}
                </span>
                <span
                  data-testid={status === "current" ? currentTestId : undefined}
                  className={`min-w-0 flex-1 text-sm text-pretty ${
                    warning ? "text-status-warning" : DESCRIPTION_TEXT[status]
                  }`}
                >
                  {description}
                </span>
                {percent !== null && (
                  <span className="text-sm font-semibold text-accent tabular-nums">
                    {percent}%
                  </span>
                )}
                <span className="sr-only">, {STATUS_WORD[status]}</span>
              </p>
              {status === "current" && showBar && (
                <StepBar
                  label={step.label}
                  percent={percent}
                  animated={animated}
                />
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

const LABEL_TEXT: Record<StepStatus, string> = {
  done: "text-ink-secondary",
  current: "text-ink-primary",
  failed: "text-status-failed",
  upcoming: "text-ink-tertiary",
  skipped: "text-ink-tertiary",
};

const DESCRIPTION_TEXT: Record<StepStatus, string> = {
  done: "text-ink-tertiary",
  current: "text-ink-primary",
  failed: "text-ink-primary",
  upcoming: "text-ink-tertiary",
  skipped: "text-ink-tertiary",
};

function StepNode({
  step,
  status,
  warned,
  order,
  animated,
}: {
  step: ProgressStep;
  status: StepStatus;
  warned: boolean;
  order: number;
  animated: boolean;
}) {
  const base =
    "relative z-10 flex size-8 shrink-0 items-center justify-center rounded-full";
  if (status === "done") {
    // Finished steps tick in one after another when the view opens or a step finishes.
    return (
      <span
        aria-hidden="true"
        className={`${base} ${warned ? "bg-status-warning" : "bg-status-done"} text-primary-ink ${
          animated ? MOTION.tickIn : ""
        }`}
        style={animated ? { animationDelay: `${order * 70}ms` } : undefined}
      >
        {warned ? (
          <span className="text-label leading-none font-bold">!</span>
        ) : (
          <CheckIcon className="size-4" strokeWidth={2.75} />
        )}
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span
        aria-hidden="true"
        className={`${base} bg-status-failed text-primary-ink`}
      >
        <CloseIcon className="size-4" strokeWidth={2.5} />
      </span>
    );
  }
  if (status === "skipped") {
    return (
      <span
        aria-hidden="true"
        className={`${base} border border-border-strong bg-surface-canvas text-ink-tertiary`}
      >
        <span className="text-label leading-none font-bold">–</span>
      </span>
    );
  }
  const Icon = step.icon;
  if (status === "current") {
    return (
      <span
        aria-hidden="true"
        className={`${base} border-2 border-accent bg-accent-soft text-accent`}
      >
        {animated && (
          <span
            className={`absolute -inset-0.5 rounded-full border-2 border-accent ${MOTION.halo}`}
          />
        )}
        <Icon className="size-4" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${base} border border-border-strong bg-surface-canvas text-ink-tertiary`}
    >
      <Icon className="size-4" />
    </span>
  );
}

/**
 * The current step's percentage, which never goes back down while that step is current: a
 * server's share can dip between polls, or be missing for a moment (then the highest so far
 * stays). A new step starts afresh.
 */
function useNeverBack(step: number, percent: number | null): number | null {
  const [held, setHeld] = useState({ step, percent });
  let next = held;
  if (held.step !== step) {
    next = { step, percent };
  } else if (
    percent !== null &&
    (held.percent === null || percent > held.percent)
  ) {
    next = { step, percent };
  }
  if (next !== held) setHeld(next);
  return next.percent;
}

/** The current step's bar: its measured share, or a sliding segment while it's unknown. */
function StepBar({
  label,
  percent,
  animated,
}: {
  label: string;
  percent: number | null;
  animated: boolean;
}) {
  return (
    <div
      role="progressbar"
      aria-label={`${label} progress`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      aria-valuetext={percent === null ? "In progress" : `${percent}%`}
      className="relative h-1.5 w-full overflow-hidden rounded-pill bg-surface-elevated"
    >
      {percent === null ? (
        <span
          className={`absolute inset-y-0 left-0 w-1/3 rounded-pill bg-accent/80 ${
            animated ? MOTION.slide : "translate-x-full"
          }`}
        />
      ) : (
        <span
          className="absolute inset-y-0 left-0 rounded-pill bg-accent transition-[width] duration-500 ease-out"
          style={{ width: `${percent}%` }}
        />
      )}
    </div>
  );
}
