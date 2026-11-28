import type { ReactNode } from "react";

import {
  AlertCircleIcon,
  CheckCircleIcon,
  InfoIcon,
  WarningIcon,
} from "./icons";

export type NoticeTone = "info" | "signal" | "success" | "danger";

const TONE_CLASS: Record<NoticeTone, string> = {
  info: "bg-surface-control text-ink-secondary",
  signal: "bg-status-warning-soft text-ink-primary",
  success: "bg-status-done-soft text-ink-primary",
  danger: "bg-status-failed-soft text-ink-primary",
};

const ICON: Record<NoticeTone, ReactNode> = {
  info: <InfoIcon className="size-4 text-ink-secondary" />,
  signal: <WarningIcon className="size-4 text-status-warning" />,
  success: <CheckCircleIcon className="size-4 text-status-done" />,
  danger: <AlertCircleIcon className="size-4 text-status-failed" />,
};

/**
 * An inline message inside a screen or form: a quiet tinted row with an icon. Use `ErrorState`
 * for a whole-screen failure and this for everything smaller.
 */
export function Notice({
  tone = "info",
  role,
  title,
  action,
  className = "",
  children,
}: {
  tone?: NoticeTone;
  role?: "alert" | "status";
  title?: ReactNode;
  action?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div
      role={role}
      className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-card px-3 py-2.5 text-sm ${TONE_CLASS[tone]} ${className}`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span aria-hidden="true" className="mt-0.5">
          {ICON[tone]}
        </span>
        <div className="min-w-0 flex-1 break-words">
          {title && <p className="font-medium text-ink-primary">{title}</p>}
          {children}
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
