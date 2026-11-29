import type { ReactNode } from "react";

import { AlertCircleIcon, WarningIcon } from "./icons";

export type ErrorStateTone = "danger" | "signal";

/**
 * A quiet failure state: an icon, a title, the message and recovery actions. `details` shows a
 * technical line (an error code) underneath. `tone="signal"` is the warning variant.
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
      className={`flex flex-col gap-4 rounded-large bg-surface-panel p-5 sm:p-6 ${className}`}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={`mt-0.5 ${
            tone === "danger" ? "text-status-failed" : "text-status-warning"
          }`}
        >
          {tone === "danger" ? (
            <AlertCircleIcon className="size-5" />
          ) : (
            <WarningIcon className="size-5" />
          )}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Heading
            className={`font-semibold text-balance text-ink-primary ${
              Heading === "h1" ? "text-title" : "text-base"
            }`}
          >
            {title}
          </Heading>
          <p className="text-sm break-words text-ink-secondary">{message}</p>
          {details && (
            <p className="mt-1.5 rounded-control bg-surface-canvas px-3 py-2 text-xs break-words text-ink-secondary tabular-nums">
              {details}
            </p>
          )}
        </div>
      </div>
      {(primaryAction || secondaryAction) && (
        <div className="flex flex-wrap items-center gap-2 sm:pl-8">
          {primaryAction}
          {secondaryAction}
        </div>
      )}
    </section>
  );
}
