"use client";

import type { ReactNode } from "react";

import { FOCUS_RING } from "./button";
import { CloseIcon } from "./icons";
import { handleRovingKey } from "./roving";
import {
  STATUS_DOT_BG,
  STATUS_SOFT_BG,
  STATUS_TEXT,
  type Status,
} from "./status";

export interface FilterChipOption<T extends string> {
  value: T;
  label: string;
  /** The status color of the chip when it's active. */
  tone?: Status;
  /** Null while it's loading: the chip keeps room for it, so it doesn't widen when it comes. */
  count?: number | null;
}

/**
 * A row of single-choice filter chips (All · Running · Queued · Done · Failed), each colored by
 * its status and showing a count. The active chip takes its status tint; the change animates.
 * It's a radio group: one Tab stop, arrows move and select.
 */
export function FilterChips<T extends string>({
  label,
  options,
  value,
  onChange,
  className = "",
}: {
  /** The group's accessible name ("Filter by status"). */
  label: string;
  options: readonly FilterChipOption<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}) {
  const values = options.map((option) => option.value);
  return (
    <div
      role="radiogroup"
      aria-label={label}
      onKeyDown={(event) => handleRovingKey(event, values, value, onChange)}
      className={`flex flex-wrap items-center gap-1.5 ${className}`}
    >
      {options.map((option) => {
        const tone = option.tone ?? "neutral";
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(option.value)}
            className={`inline-flex h-8 items-center gap-1.5 rounded-pill px-3 text-sm font-medium transition-[background-color,color,transform] duration-200 ease-out active:scale-[0.97] ${
              active
                ? `${STATUS_SOFT_BG[tone]} ${STATUS_TEXT[tone]}`
                : "text-ink-secondary hover:bg-surface-control hover:text-ink-primary"
            } ${FOCUS_RING}`}
          >
            {tone !== "neutral" && (
              <span
                aria-hidden="true"
                className={`size-1.5 rounded-full ${STATUS_DOT_BG[tone]} transition-opacity duration-200 ${
                  active ? "opacity-100" : "opacity-60"
                }`}
              />
            )}
            {option.label}
            {option.count !== undefined && (
              <span
                aria-hidden={option.count === null || undefined}
                className={`tabular-nums transition-colors duration-200 ${
                  option.count === null ? "invisible" : ""
                } ${active ? "opacity-80" : "text-ink-tertiary"}`}
              >
                {option.count ?? 0}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/**
 * A removable filter next to the chips ("Jynxzi ✕"): a quiet pill with an optional leading
 * avatar or icon and a remove button named "Remove filter: Jynxzi".
 */
export function FilterTag({
  label,
  onRemove,
  leading,
  className = "",
}: {
  label: string;
  onRemove: () => void;
  leading?: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex h-8 items-center gap-1.5 rounded-pill bg-surface-control pr-1 text-sm font-medium text-ink-primary ${
        leading ? "pl-1.5" : "pl-3"
      } ${className}`}
    >
      {leading}
      <span className="max-w-40 truncate">{label}</span>
      <button
        type="button"
        aria-label={`Remove filter: ${label}`}
        onClick={onRemove}
        className={`inline-flex size-6 items-center justify-center rounded-pill text-ink-secondary transition-colors hover:bg-surface-elevated hover:text-ink-primary ${FOCUS_RING}`}
      >
        <CloseIcon className="size-3.5" />
      </button>
    </span>
  );
}
