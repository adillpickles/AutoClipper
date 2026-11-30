"use client";

import { useLayoutEffect, useState, type ReactNode } from "react";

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

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
  /** False for the first placement, which doesn't slide in from nowhere. */
  animate: boolean;
}

/**
 * Where the active chip is inside the group, kept current as chips resize (a count arrives) or
 * wrap. Null until measured (the server render), when the active chip draws its own tint.
 */
function useActiveBox(group: HTMLDivElement | null, value: string): Box | null {
  const [box, setBox] = useState<Box | null>(null);
  useLayoutEffect(() => {
    if (!group) return;
    const active = group.querySelector<HTMLElement>('[aria-checked="true"]');
    // No chip matches the value: nothing is drawn (see `FilterChips`).
    if (!active) return;
    const measure = () => {
      const next = {
        left: active.offsetLeft,
        top: active.offsetTop,
        width: active.offsetWidth,
        height: active.offsetHeight,
      };
      setBox((previous) =>
        previous &&
        previous.left === next.left &&
        previous.top === next.top &&
        previous.width === next.width &&
        previous.height === next.height
          ? previous
          : { ...next, animate: previous !== null },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    for (const chip of Array.from(group.children)) observer.observe(chip);
    return () => observer.disconnect();
  }, [group, value]);
  return box;
}

/**
 * A row of single-choice filter chips (All · Running · Queued · Done · Failed), each colored by
 * its status and showing a count, in 11px text. The active chip takes its status tint, which
 * slides to the newly chosen chip (200 ms on the app's ease-out curve; off under reduced
 * motion). It's a radio group: one Tab stop, arrows move and select.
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
  const [group, setGroup] = useState<HTMLDivElement | null>(null);
  const box = useActiveBox(group, value);
  const activeOption = options.find((option) => option.value === value);
  const activeTone = activeOption?.tone ?? "neutral";

  return (
    <div
      ref={setGroup}
      role="radiogroup"
      aria-label={label}
      onKeyDown={(event) => handleRovingKey(event, values, value, onChange)}
      className={`relative flex flex-wrap items-center gap-1.5 ${className}`}
    >
      {box && activeOption && (
        <span
          aria-hidden="true"
          data-testid="filter-chip-indicator"
          className={`pointer-events-none absolute top-0 left-0 rounded-pill ${STATUS_SOFT_BG[activeTone]} ${
            box.animate
              ? "transition-[transform,width,height,background-color] duration-200 ease-out"
              : ""
          }`}
          style={{
            width: box.width,
            height: box.height,
            transform: `translate(${box.left}px, ${box.top}px)`,
          }}
        />
      )}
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
            className={`relative inline-flex h-8 items-center gap-1.5 rounded-pill px-3 text-2xs font-medium transition-[background-color,color,transform] duration-200 ease-out active:scale-[0.97] ${
              active
                ? `${box ? "" : STATUS_SOFT_BG[tone]} ${STATUS_TEXT[tone]}`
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
      className={`inline-flex h-8 items-center gap-1.5 rounded-pill bg-surface-control pr-1 text-2xs font-medium text-ink-primary ${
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
