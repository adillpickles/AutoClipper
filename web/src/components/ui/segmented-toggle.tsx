"use client";

import type { ReactNode } from "react";

import { FOCUS_RING } from "./button";
import { handleRovingKey } from "./roving";
import { Tooltip } from "./tooltip";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
}

/**
 * A small single-choice switcher (Grid · List · Timeline; By channel · All · Gallery). It's a
 * radio group: one Tab stop, arrows move and select. With `iconOnly`, each segment shows its
 * icon, keeps `label` as its accessible name and shows it as a tooltip.
 */
export function SegmentedToggle<T extends string>({
  label,
  options,
  value,
  onChange,
  iconOnly = false,
  size = "md",
  className = "",
}: {
  /** The group's accessible name ("View"). */
  label: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  iconOnly?: boolean;
  size?: "sm" | "md";
  className?: string;
}) {
  const values = options.map((option) => option.value);
  const disabled = (v: T) =>
    options.find((option) => option.value === v)?.disabled ?? false;

  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={(event) =>
        handleRovingKey(event, values, value, onChange, disabled)
      }
      className={`inline-flex shrink-0 items-center gap-0.5 rounded-pill bg-surface-control p-0.5 ${className}`}
    >
      {options.map((option) => {
        const selected = option.value === value;
        const segment = (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={iconOnly ? option.label : undefined}
            tabIndex={selected ? 0 : -1}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            className={`inline-flex items-center justify-center gap-1.5 rounded-pill font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45 ${
              size === "sm" ? "h-7 text-xs" : "h-8 text-sm"
            } ${iconOnly ? (size === "sm" ? "w-8" : "w-9") : "px-3"} ${
              selected
                ? "bg-surface-elevated text-ink-primary"
                : "text-ink-secondary hover:text-ink-primary"
            } ${FOCUS_RING}`}
          >
            {option.icon}
            {!iconOnly && option.label}
          </button>
        );
        return iconOnly ? (
          <Tooltip key={option.value} content={option.label}>
            {segment}
          </Tooltip>
        ) : (
          segment
        );
      })}
    </div>
  );
}
