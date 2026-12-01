"use client";

import { Spinner } from "@/components/ui/progress";

import { ArrowRightIcon } from "@/components/start/icons";

export type SubmitPhase =
  | { kind: "idle" }
  | { kind: "uploading"; percent: number | null }
  | { kind: "creating" };

/** The button's words: "Find moments", or what it's waiting for. */
function phaseLabel(phase: SubmitPhase): string {
  if (phase.kind === "uploading") {
    return `Uploading${phase.percent === null ? "" : ` ${phase.percent}%`}…`;
  }
  return phase.kind === "creating" ? "Starting…" : "Find moments";
}

/**
 * The page's one main action, in the color of what the job makes (`--tone`, set by the page):
 * "Find moments", or what it's waiting for.
 */
export function FindMomentsButton({
  phase,
  disabled,
  onClick,
  className = "",
}: {
  phase: SubmitPhase;
  disabled: boolean;
  onClick: () => void;
  className?: string;
}) {
  const busy = phase.kind !== "idle";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`group inline-flex h-12 items-center justify-center gap-2 rounded-pill bg-[var(--tone)] px-7 text-base font-semibold whitespace-nowrap text-option-ink transition-[filter,opacity] duration-150 ease-out select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring enabled:hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45 ${className}`}
    >
      {busy && <Spinner className="size-4" />}
      {phaseLabel(phase)}
      {!busy && (
        <ArrowRightIcon className="size-[1.125rem] transition-transform duration-150 ease-out group-enabled:group-hover:translate-x-0.5" />
      )}
    </button>
  );
}

/**
 * Below 1024px: the button in a bar stuck to the bottom of the screen. A submit error or the
 * reason the button is off shows above it, next to the button. Screen readers get the error from
 * the page's own alert, so the bar's copy isn't announced again.
 */
export function MobileSubmitBar({
  phase,
  canSubmit,
  message,
  failed,
  onSubmit,
}: {
  phase: SubmitPhase;
  canSubmit: boolean;
  /** A submit error or why the button is off. */
  message: string | null;
  failed: boolean;
  onSubmit: () => void;
}) {
  return (
    <div
      data-testid="mobile-submit-bar"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-border-subtle bg-surface-canvas/90 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md lg:hidden"
    >
      <div className="mx-auto flex max-w-xl flex-col gap-2">
        {message && (
          <p
            aria-hidden="true"
            data-testid="mobile-submit-message"
            className={`line-clamp-2 text-center text-sm ${
              failed ? "text-status-failed" : "text-ink-secondary"
            }`}
          >
            {message}
          </p>
        )}
        <FindMomentsButton
          phase={phase}
          disabled={!canSubmit}
          onClick={onSubmit}
          className="w-full"
        />
      </div>
    </div>
  );
}
