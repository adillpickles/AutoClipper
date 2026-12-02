"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { handleRovingKey } from "@/components/ui/roving";

import { toneStyle, type OutputTone } from "./output-tone";

export interface ToneOption<T extends string> {
  value: T;
  label: string;
  icon: ReactNode;
  tone: OutputTone;
}

type Thumb = { left: number; width: number };

const SIZE_CLASS = {
  lg: "h-11 px-4 text-label max-[419px]:h-10 max-[419px]:px-3 max-[419px]:text-sm",
  md: "h-9 px-3.5 text-sm",
} as const;

/**
 * One choice of several, each with its own color: a radio group (one Tab stop; arrows move and
 * pick) drawn as a segmented pill. A thumb in the chosen option's color slides to it; the slide
 * is off under reduced motion. Each option's icon carries its color at rest, so the colors read
 * before anything is picked. With more options than fit, the row scrolls sideways, fading at the
 * edge that has more.
 */
export function ToneSelector<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  size = "lg",
  hideIconsOnPhone = false,
  className = "",
}: {
  /** The group's accessible name. */
  label: string;
  options: readonly ToneOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  size?: keyof typeof SIZE_CLASS;
  /** Below 420px the options show only their names, so three fit a phone. */
  hideIconsOnPhone?: boolean;
  className?: string;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLDivElement>();
  const setList = useCallback(
    (element: HTMLDivElement | null) => {
      listRef.current = element;
      fadeTarget(element);
    },
    [fadeTarget],
  );
  const [thumb, setThumb] = useState<Thumb | null>(null);
  // The first placement doesn't slide in from the left edge.
  const [sliding, setSliding] = useState(false);
  const selected = options.find((option) => option.value === value);
  const index = selected ? options.indexOf(selected) : -1;
  const shape = options.map((option) => option.label).join("\n");

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    function measure() {
      const target =
        list?.querySelectorAll<HTMLElement>('[role="radio"]')[index];
      const next =
        target && target.offsetWidth > 0
          ? { left: target.offsetLeft, width: target.offsetWidth }
          : null;
      setThumb((current) =>
        current?.left === next?.left && current?.width === next?.width
          ? current
          : next,
      );
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    for (const radio of list.querySelectorAll('[role="radio"]')) {
      observer.observe(radio);
    }
    return () => observer.disconnect();
  }, [index, shape]);

  useEffect(() => {
    if (!thumb || sliding) return;
    const frame = requestAnimationFrame(() => setSliding(true));
    return () => cancelAnimationFrame(frame);
  }, [thumb, sliding]);

  const values = options.map((option) => option.value);
  return (
    <div
      ref={setList}
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      style={fadeStyle}
      onKeyDown={(event) => {
        if (!disabled) handleRovingKey(event, values, value, onChange);
      }}
      className={`relative flex max-w-full min-w-0 [scrollbar-width:none] items-center overflow-x-auto rounded-pill border border-border-subtle bg-surface-sidebar/80 p-1 backdrop-blur-sm ${className}`}
    >
      {thumb && selected && (
        <span
          aria-hidden="true"
          data-testid="tone-thumb"
          className="absolute top-1 bottom-1 left-0 rounded-pill bg-[var(--tone)] ease-out motion-safe:duration-300"
          style={{
            ...toneStyle(selected.tone),
            width: thumb.width,
            transform: `translateX(${thumb.left}px)`,
            transitionProperty: sliding ? "transform, width, --tone" : "none",
          }}
        />
      )}
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            style={toneStyle(option.tone)}
            data-tone={option.tone}
            className={`relative z-[1] flex shrink-0 items-center gap-2 rounded-pill font-medium whitespace-nowrap transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45 ${FOCUS_RING} ${SIZE_CLASS[size]} ${
              checked
                ? `text-option-ink ${thumb ? "" : "bg-[var(--tone)]"}`
                : "text-ink-secondary hover:text-ink-primary"
            }`}
          >
            <span
              aria-hidden="true"
              className={`${checked ? "" : "text-[var(--tone)]"} ${
                hideIconsOnPhone ? "max-[419px]:hidden" : ""
              } [&_svg]:size-4`}
            >
              {option.icon}
            </span>
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
