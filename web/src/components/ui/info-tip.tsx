"use client";

import type { ReactNode } from "react";

import { FOCUS_RING } from "./button";
import { InfoIcon } from "./icons";
import { Popover } from "./popover";

/**
 * An (i) button that opens a small popover of explanation. This is where help text goes, so
 * screens don't need explanatory paragraphs. `label` names the button ("About the range").
 */
export function InfoTip({
  label,
  side = "bottom",
  className = "",
  children,
}: {
  label: string;
  side?: "top" | "bottom" | "left" | "right";
  className?: string;
  children: ReactNode;
}) {
  return (
    <Popover
      label={label}
      side={side}
      align="center"
      className="max-w-72 text-sm leading-5 text-ink-secondary"
      trigger={(props) => (
        <button
          type="button"
          aria-label={label}
          // A popover that opens skips (i) buttons when it moves focus in.
          data-info-tip=""
          {...props}
          className={`inline-flex size-5 shrink-0 items-center justify-center rounded-pill text-ink-tertiary transition-colors hover:text-ink-primary aria-expanded:text-ink-primary ${FOCUS_RING} ${className}`}
        >
          <InfoIcon className="size-3.5" />
        </button>
      )}
    >
      {children}
    </Popover>
  );
}
