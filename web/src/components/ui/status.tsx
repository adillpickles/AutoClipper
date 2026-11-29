import type { ReactNode } from "react";

/** The six status colors. `warning` is for quiet result warnings only. */
export type Status =
  "neutral" | "running" | "queued" | "done" | "failed" | "warning";

export const STATUS_LABEL: Record<Status, string> = {
  neutral: "All",
  running: "Running",
  queued: "Queued",
  done: "Done",
  failed: "Failed",
  warning: "Warning",
};

export const STATUS_TEXT: Record<Status, string> = {
  neutral: "text-status-neutral",
  running: "text-status-running",
  queued: "text-status-queued",
  done: "text-status-done",
  failed: "text-status-failed",
  warning: "text-status-warning",
};

export const STATUS_SOFT_BG: Record<Status, string> = {
  neutral: "bg-status-neutral-soft",
  running: "bg-status-running-soft",
  queued: "bg-status-queued-soft",
  done: "bg-status-done-soft",
  failed: "bg-status-failed-soft",
  warning: "bg-status-warning-soft",
};

export const STATUS_DOT_BG: Record<Status, string> = {
  neutral: "bg-status-neutral",
  running: "bg-status-running",
  queued: "bg-status-queued",
  done: "bg-status-done",
  failed: "bg-status-failed",
  warning: "bg-status-warning",
};

/** A 6px status dot. It pulses while running (only when motion is allowed). */
export function StatusDot({
  status,
  pulse = status === "running",
  className = "",
}: {
  status: Status;
  pulse?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex size-1.5 shrink-0 rounded-full ${STATUS_DOT_BG[status]} ${className}`}
    >
      {pulse && (
        <span
          className={`absolute inset-0 rounded-full ${STATUS_DOT_BG[status]} opacity-70 motion-safe:animate-ping`}
        />
      )}
    </span>
  );
}

/**
 * A quiet status chip: a tint, colored text and a dot. The text defaults to the status name
 * ("Running"); pass children for anything else ("Queued · 2nd").
 */
export function StatusChip({
  status,
  dot = true,
  className = "",
  children,
}: {
  status: Status;
  dot?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-2xs font-medium whitespace-nowrap ${STATUS_SOFT_BG[status]} ${STATUS_TEXT[status]} ${className}`}
    >
      {dot && <StatusDot status={status} />}
      {children ?? STATUS_LABEL[status]}
    </span>
  );
}
