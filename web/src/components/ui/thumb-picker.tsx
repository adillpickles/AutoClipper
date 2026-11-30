"use client";

import type { ReactNode } from "react";

import { useEdgeFade } from "./edge-fade";
import { CheckIcon } from "./icons";
import { handleRovingKey } from "./roving";

export interface ThumbOption<T extends string> {
  value: T;
  label: string;
  /** The picture: an image, a CSS sample (a caption style), a layout diagram. */
  thumb: ReactNode;
  disabled?: boolean;
}

const ASPECT_CLASS = {
  "9/16": "aspect-[9/16]",
  "3/4": "aspect-[3/4]",
  "1/1": "aspect-square",
  "4/3": "aspect-[4/3]",
  "16/9": "aspect-video",
} as const;

/** Thumbnail widths in a row: `sm` for popover pickers, `md` for sections, `lg` for panels. */
const SIZE_CLASS = {
  sm: "w-14",
  md: "w-20",
  lg: "w-28",
} as const;

/**
 * A row or grid of selectable thumbnails (layouts, caption styles). The selected one gets a
 * white outline and a check mark. It's a radio group: one Tab stop, arrows move and select.
 * `disabled` turns the whole group off (captions when the server can't render them). A row that
 * doesn't fit fades out on the side with more to scroll to.
 */
export function ThumbPicker<T extends string>({
  label,
  options,
  value,
  onChange,
  aspect = "9/16",
  layout = "row",
  columns = 4,
  size = "md",
  thumbClassName,
  pictureClassName = "w-full",
  disabled: groupDisabled = false,
  className = "",
}: {
  /** The group's accessible name ("Caption style"). */
  label: string;
  options: readonly ThumbOption<T>[];
  value: T;
  onChange: (value: T) => void;
  aspect?: keyof typeof ASPECT_CLASS;
  /** `row` scrolls sideways when it doesn't fit; `grid` wraps into `columns`. */
  layout?: "row" | "grid";
  columns?: number;
  /** Width of each thumbnail in a row. */
  size?: keyof typeof SIZE_CLASS;
  /** A custom width class for each thumbnail in a row, instead of `size`. */
  thumbClassName?: string;
  /**
   * A width class for the picture alone, narrower than the option and centred in it, so a
   * compact picker keeps whole labels (settings' small layout diagrams).
   */
  pictureClassName?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLDivElement>();
  const values = options.map((option) => option.value);
  const disabled = (v: T) =>
    groupDisabled ||
    (options.find((option) => option.value === v)?.disabled ?? false);

  return (
    <div
      ref={layout === "row" ? fadeTarget : undefined}
      role="radiogroup"
      aria-label={label}
      aria-disabled={groupDisabled || undefined}
      onKeyDown={(event) =>
        handleRovingKey(event, values, value, onChange, disabled)
      }
      className={`${
        layout === "grid"
          ? "grid gap-3"
          : "-m-1 flex [scrollbar-width:thin] gap-3 overflow-x-auto p-1"
      } ${className}`}
      style={
        layout === "grid"
          ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }
          : fadeStyle
      }
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.label}
            tabIndex={selected ? 0 : -1}
            disabled={groupDisabled || option.disabled}
            onClick={() => onChange(option.value)}
            className={`group flex shrink-0 flex-col items-center gap-1.5 rounded-card text-center outline-none disabled:cursor-not-allowed disabled:opacity-45 ${
              layout === "row" ? (thumbClassName ?? SIZE_CLASS[size]) : ""
            }`}
          >
            <span
              className={`relative block ${pictureClassName} overflow-hidden rounded-control bg-surface-control outline-offset-2 transition-[outline-color] duration-150 ${ASPECT_CLASS[aspect]} ${
                selected
                  ? "outline-2 outline-primary"
                  : "outline-2 outline-transparent group-hover:outline-border-strong"
              } group-focus-visible:outline-focus-ring`}
            >
              {option.thumb}
              {selected && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 inline-flex size-4 items-center justify-center rounded-full bg-primary text-primary-ink"
                >
                  <CheckIcon className="size-3" strokeWidth={2.5} />
                </span>
              )}
            </span>
            <span
              aria-hidden="true"
              className={`max-w-full truncate text-sm ${
                selected ? "text-ink-primary" : "text-ink-secondary"
              }`}
            >
              {option.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}
