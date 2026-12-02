"use client";

import { useId, useState, type ReactNode } from "react";

import { useEdgeFade } from "@/components/ui/edge-fade";
import { CheckIcon } from "@/components/ui/icons";
import { handleRovingKey } from "@/components/ui/roving";

export interface PreviewOption<T extends string> {
  value: T;
  label: string;
  /** One short line on what the option does. */
  description?: string;
  /** The picture: a layout's preview image, a caption style's sample. */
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
 * Where the options' descriptions show: under each option (`each`), one line under the group
 * for the option under the pointer, else the selected one (`selected`), `each` from the `sm`
 * breakpoint up and `selected` below it (`auto`), or not at all (`none`). Screen readers hear
 * each option's own description in every mode but `none`.
 */
export type DescribeMode = "none" | "each" | "selected" | "auto";

/**
 * A row or grid of selectable pictures (layout previews, caption styles), like `ThumbPicker`
 * but with the selection marked under the picture (a white outline and a check by the name),
 * so nothing covers the picture and a caption sample can sit in its middle. Options can carry
 * a one-line description (`describe`). It's a radio group: one Tab stop, arrows move and
 * select. `disabled` turns the whole group off.
 */
export function PreviewPicker<T extends string>({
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
  describe = "none",
  disabled: groupDisabled = false,
  className = "",
}: {
  /** The group's accessible name ("Layout"). */
  label: string;
  options: readonly PreviewOption<T>[];
  value: T;
  onChange: (value: T) => void;
  aspect?: keyof typeof ASPECT_CLASS;
  /** `row` scrolls sideways when it doesn't fit; `grid` wraps into `columns`. */
  layout?: "row" | "grid";
  columns?: number;
  /** Width of each option in a row. */
  size?: keyof typeof SIZE_CLASS;
  /** A custom width class for each option in a row, instead of `size`. */
  thumbClassName?: string;
  /** A width class for the picture alone, narrower than the option and centred in it. */
  pictureClassName?: string;
  describe?: DescribeMode;
  disabled?: boolean;
  className?: string;
}) {
  const baseId = useId();
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLDivElement>();
  const [pointed, setPointed] = useState<T | null>(null);
  const values = options.map((option) => option.value);
  const disabled = (v: T) =>
    groupDisabled ||
    (options.find((option) => option.value === v)?.disabled ?? false);
  const descriptionId = (index: number) => `${baseId}-description-${index}`;
  const hasDescriptions =
    describe !== "none" && options.some((option) => option.description);
  // The line under the group: the option under the pointer, else the selected one.
  const shown =
    options.find((option) => option.value === pointed) ??
    options.find((option) => option.value === value);
  const eachClass =
    describe === "each" ? "" : describe === "auto" ? "max-sm:hidden" : "hidden";
  const lineClass = describe === "auto" ? "sm:hidden" : "";

  const group = (
    <div
      ref={layout === "row" ? fadeTarget : undefined}
      role="radiogroup"
      aria-label={label}
      aria-disabled={groupDisabled || undefined}
      onKeyDown={(event) =>
        handleRovingKey(event, values, value, onChange, disabled)
      }
      onPointerLeave={() => setPointed(null)}
      className={`${
        layout === "grid"
          ? "grid gap-x-3 gap-y-4"
          : "-m-1 flex [scrollbar-width:thin] gap-3 overflow-x-auto p-1"
      } ${className}`}
      style={
        layout === "grid"
          ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }
          : fadeStyle
      }
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        const described = hasDescriptions && option.description;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.label}
            aria-describedby={described ? descriptionId(index) : undefined}
            tabIndex={selected ? 0 : -1}
            disabled={groupDisabled || option.disabled}
            onClick={() => onChange(option.value)}
            onPointerEnter={() => setPointed(option.value)}
            className={`group flex min-w-0 shrink-0 flex-col items-center gap-2 rounded-card text-center outline-none disabled:cursor-not-allowed disabled:opacity-45 ${
              layout === "row" ? (thumbClassName ?? SIZE_CLASS[size]) : ""
            }`}
          >
            <span
              className={`relative block ${pictureClassName} overflow-hidden rounded-control bg-surface-control outline-offset-2 transition-[outline-color,transform] duration-150 ease-out ${ASPECT_CLASS[aspect]} ${
                selected
                  ? "outline-2 outline-primary"
                  : "outline-2 outline-transparent group-hover:outline-border-strong motion-safe:group-hover:-translate-y-0.5"
              } group-focus-visible:outline-focus-ring`}
            >
              {option.thumb}
            </span>
            <span
              aria-hidden="true"
              className="flex max-w-full min-w-0 flex-col items-center gap-0.5"
            >
              {/* One line in a row, whose options are as wide as the caller makes them, so the
                  check never pushes a name onto a second line; a narrow grid wraps a long name
                  rather than cutting it off. */}
              <span
                className={`max-w-full text-sm leading-snug ${
                  layout === "row"
                    ? "whitespace-nowrap"
                    : "text-balance break-words"
                } ${
                  selected
                    ? "font-medium text-ink-primary"
                    : "text-ink-secondary group-hover:text-ink-primary"
                }`}
              >
                {selected && (
                  <CheckIcon
                    className="mr-0.5 inline size-3 -translate-y-px align-middle text-primary"
                    strokeWidth={2.75}
                  />
                )}
                {option.label}
              </span>
              {described && (
                <span
                  id={descriptionId(index)}
                  className={`text-xs text-pretty text-ink-tertiary ${eachClass}`}
                >
                  {option.description}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );

  if (!hasDescriptions || describe === "each") return group;
  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {group}
      <p
        aria-hidden="true"
        data-testid="picker-description"
        className={`min-h-5 text-sm text-pretty text-ink-secondary ${lineClass}`}
      >
        {shown?.description}
      </p>
    </div>
  );
}
