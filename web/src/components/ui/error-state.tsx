import type { ReactNode } from "react";

import { AlertCircleIcon, WarningIcon } from "./icons";

export type ErrorStateTone = "danger" | "signal";

/**
 * A quiet failure state, laid out like `EmptyState` and with no box around it: an icon, the
 * title, the message and the recovery actions ("Try again"), centred. `details` adds a quieter
 * technical line (an error code). `tone="signal"` is the warning variant.
 */
export function ErrorState({
  title,
  message,
  details,
  heading: Heading = "h2",
  tone = "danger",
  alert = false,
  primaryAction,
  secondaryAction,
  className = "",
}: {
  title: string;
  message: string;
  details?: string;
  heading?: "h1" | "h2" | "h3";
  tone?: ErrorStateTone;
  alert?: boolean;
  primaryAction?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}) {
  return (
    <section
      role={alert ? "alert" : undefined}
      className={`flex flex-col items-center gap-3 px-5 py-12 text-center sm:py-16 ${className}`}
    >
      <span
        aria-hidden="true"
        className={`[&_svg]:size-7 ${
          tone === "danger" ? "text-status-failed" : "text-status-warning"
        }`}
      >
        {tone === "danger" ? <AlertCircleIcon /> : <WarningIcon />}
      </span>
      <div className="flex max-w-md flex-col gap-1">
        <Heading className="text-label font-medium text-balance text-ink-primary">
          {title}
        </Heading>
        <p className="text-sm text-pretty break-words text-ink-secondary">
          {message}
        </p>
        {details && (
          <p className="text-sm break-words text-ink-tertiary tabular-nums">
            {details}
          </p>
        )}
      </div>
      {(primaryAction || secondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
          {primaryAction}
          {secondaryAction}
        </div>
      )}
    </section>
  );
}
