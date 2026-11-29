"use client";

import { Button } from "@/components/ui/button";
import type { Export } from "@/lib/api/types";
import { renderPercent } from "@/lib/render-progress";

/**
 * The editor's main action: a white "Export" pill. While the clip renders it becomes a pill
 * that fills up with the render's progress ("Exporting 40%", or "Queued" while it waits).
 */
export function ExportButton({
  rendering,
  disabled,
  onExport,
  describedBy,
  className,
}: {
  /** The export while it's queued or running; null otherwise. */
  rendering: Export | null;
  disabled: boolean;
  onExport: () => void;
  describedBy?: string;
  /** Extra classes for the Export button (not the progress pill). */
  className?: string;
}) {
  if (rendering) {
    const queued = rendering.state === "queued";
    const percent = queued ? null : renderPercent(rendering.progress);
    const text = queued
      ? "Queued"
      : percent === null
        ? "Exporting"
        : `Exporting ${percent}%`;
    return (
      <span
        role="progressbar"
        aria-label="Exporting the clip"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={text}
        data-testid="export-progress"
        className="relative inline-flex h-8 min-w-28 items-center justify-center overflow-hidden rounded-pill border border-primary/60 px-3.5 text-sm font-semibold whitespace-nowrap tabular-nums"
      >
        <span
          aria-hidden="true"
          className="absolute inset-y-0 left-0 bg-primary transition-[width] duration-500 ease-out"
          style={{ width: `${percent ?? 0}%` }}
        />
        {queued || percent === null ? (
          <span
            aria-hidden="true"
            className="absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/15 to-transparent motion-safe:animate-sheen motion-reduce:hidden"
          />
        ) : null}
        <span className="relative text-white mix-blend-difference">{text}</span>
      </span>
    );
  }
  return (
    <Button
      size="sm"
      onClick={onExport}
      disabled={disabled}
      aria-describedby={describedBy}
      className={className}
    >
      Export
    </Button>
  );
}
