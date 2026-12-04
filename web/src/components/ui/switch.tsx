"use client";

import { FOCUS_RING } from "./button";

/**
 * An on/off switch (a `role="switch"` button). Name it with `label`, or point
 * `aria-labelledby` at a visible label next to it.
 */
export function Switch({
  checked,
  onCheckedChange,
  label,
  id,
  disabled = false,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
  className = "",
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label?: string;
  id?: string;
  disabled?: boolean;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={`group relative inline-flex h-5 w-9 shrink-0 items-center rounded-pill transition-colors duration-200 ease-out disabled:cursor-not-allowed disabled:opacity-45 ${
        // On: the accent track with a white knob on the right, so it never reads as off.
        checked ? "bg-accent" : "bg-surface-elevated"
      } ${FOCUS_RING} ${className}`}
    >
      <span
        aria-hidden="true"
        className={`absolute top-0.5 left-0.5 size-4 rounded-full transition-transform duration-200 ease-out ${
          checked ? "translate-x-4 bg-white" : "bg-ink-secondary"
        }`}
      />
    </button>
  );
}
