"use client";

import type { Ref } from "react";

import { buttonClasses, FOCUS_RING } from "@/components/ui/button";
import type { Export } from "@/lib/api/types";
import { renderPercent } from "@/lib/render-progress";

// Compact on a phone (just the percentage shows), so the clip's title keeps its room.
const RENDERING_CLASS = `relative inline-flex h-10 min-w-16 cursor-default items-center justify-center overflow-hidden rounded-pill border border-primary/60 px-3 text-label font-semibold whitespace-nowrap tabular-nums sm:min-w-32 sm:px-5 ${FOCUS_RING}`;

/**
 * The editor's main action: a large white "Export" pill. While the clip renders it becomes a pill
 * that fills up with the render's progress ("Exporting 40%", or "Queued" while it waits).
 *
 * It's one `<button>` from start to finish, so keyboard focus stays on it while the clip
 * renders: `aria-disabled` (not `disabled`, which would drop focus) with the progress bar
 * inside it.
 */
export function ExportButton({
  rendering,
  disabled,
  onExport,
  describedBy,
  className,
  ref,
}: {
  /** The export while it's queued or running; null otherwise. */
  rendering: Export | null;
  disabled: boolean;
  onExport: () => void;
  describedBy?: string;
  /** Extra classes for the Export button (not the progress pill). */
  className?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  if (!rendering) {
    return (
      <button
        ref={ref}
        type="button"
        onClick={onExport}
        disabled={disabled}
        aria-describedby={describedBy}
        className={buttonClasses({
          size: "lg",
          // Compact on a phone, where the clip's title needs the room.
          className: `max-sm:px-4 sm:min-w-32 ${className ?? ""}`,
        })}
      >
        Export
      </button>
    );
  }
  const queued = rendering.state === "queued";
  const percent = queued ? null : renderPercent(rendering.progress);
  const text = queued
    ? "Queued"
    : percent === null
      ? "Exporting"
      : `Exporting ${percent}%`;
  return (
    <button
      ref={ref}
      type="button"
      aria-disabled="true"
      aria-label={queued ? "Export queued" : text}
      aria-describedby={describedBy}
      className={RENDERING_CLASS}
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
      <span
        role="progressbar"
        aria-label="Exporting the clip"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={text}
        data-testid="export-progress"
        className="relative text-white mix-blend-difference"
      >
        {queued || percent === null ? (
          text
        ) : (
          <>
            {/* "88%" on a phone; the progress bar's value text says it in full. */}
            <span className="max-sm:hidden">Exporting </span>
            {percent}%
          </>
        )}
      </span>
    </button>
  );
}
