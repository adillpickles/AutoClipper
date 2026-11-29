import type { ReactNode } from "react";

export type BadgeTone =
  | "neutral"
  | "accent"
  | "signal"
  | "success"
  | "danger"
  | "solid-accent"
  | "media";

// Quiet chips: a tint and colored text, no border. `signal` is the warning tone (amber is
// otherwise data-only).
const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: "bg-surface-control text-ink-secondary",
  accent: "bg-accent-soft text-accent-soft-ink",
  signal: "bg-status-warning-soft text-status-warning",
  success: "bg-status-done-soft text-status-done",
  danger: "bg-status-failed-soft text-status-failed",
  "solid-accent": "bg-accent text-accent-ink",
  // On top of video thumbnails.
  media: "bg-black/70 text-white backdrop-blur-sm",
};

const DOT_CLASS: Record<BadgeTone, string> = {
  neutral: "bg-ink-tertiary",
  accent: "bg-accent",
  signal: "bg-status-warning",
  success: "bg-status-done",
  danger: "bg-status-failed",
  "solid-accent": "bg-accent-ink",
  media: "bg-white",
};

/**
 * A short status label. `dot` adds a tally light; `live` makes it pulse (motion-safe only),
 * for work that is running right now.
 */
export function Badge({
  tone = "neutral",
  dot = false,
  live = false,
  mono = false,
  className = "",
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  live?: boolean;
  mono?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-2xs font-medium whitespace-nowrap ${
        mono ? "tabular-nums" : ""
      } ${TONE_CLASS[tone]} ${className}`}
    >
      {(dot || live) && (
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${DOT_CLASS[tone]} ${
            live ? "motion-safe:animate-pulse" : ""
          }`}
        />
      )}
      {children}
    </span>
  );
}
