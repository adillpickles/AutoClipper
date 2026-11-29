"use client";

import { Button } from "@/components/ui/button";

/**
 * The floating bar of select mode: "3 selected · Clear · Analyze". It slides in at the bottom of
 * the window once something is selected; `error` shows above it when some VODs couldn't be
 * queued.
 */
export function SelectionBar({
  count,
  queuing,
  error,
  onClear,
  onAnalyze,
}: {
  count: number;
  queuing: boolean;
  error: string | null;
  onClear: () => void;
  onAnalyze: () => void;
}) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex flex-col items-center gap-2 px-4 sm:bottom-6">
      {error && (
        <p
          role="alert"
          className="pointer-events-auto max-w-md rounded-card bg-status-failed-soft px-3 py-2 text-center text-sm text-status-failed backdrop-blur-md"
        >
          {error}
        </p>
      )}
      {count > 0 && (
        <div
          role="region"
          aria-label="Selected VODs"
          className="pointer-events-auto flex items-center gap-1 rounded-pill border border-border-strong bg-surface-elevated py-1.5 pr-1.5 pl-4 motion-safe:animate-rise-in"
        >
          <span
            aria-live="polite"
            className="pr-1 text-sm font-medium whitespace-nowrap text-ink-primary tabular-nums"
          >
            {count} selected
          </span>
          <span aria-hidden="true" className="text-ink-tertiary">
            ·
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={onClear}
            disabled={queuing}
          >
            Clear
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={onAnalyze}
            disabled={queuing}
            className="px-4"
          >
            {queuing ? "Queuing…" : "Analyze"}
          </Button>
        </div>
      )}
    </div>
  );
}
