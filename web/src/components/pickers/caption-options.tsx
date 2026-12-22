"use client";

// The caption options control (contract § 6.6a): text, outline and highlight colours and where
// captions sit, each one click from the caption style's own look, with a live preview drawn the
// way the renderer draws them. Shared by Settings (a profile's options), the setup page's
// Customise section, the clip editor's Captions panel and the highlights dialog.

import { useId, useRef, type KeyboardEvent, type PointerEvent } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { CheckIcon } from "@/components/ui/icons";
import { handleRovingKey } from "@/components/ui/roving";
import type {
  CaptionOptions,
  CaptionPlacement,
  CaptionStyle,
} from "@/lib/api/types";
import { normalizedCaptionOptions } from "@/lib/automatic-outputs";
import { screenshareTopFraction } from "@/lib/crop";
import type { SetupLayout } from "@/lib/profiles";

import {
  CaptionSample,
  captionSamplePosition,
  litColor,
  placementYBounds,
  STYLE_STROKE_COLOR,
  STYLE_TEXT_COLOR,
} from "./style-samples";
import { LAYOUT_EXAMPLE_FRAME_SRC, layoutPreviewSrc } from "./style-thumbs";

/** The ready-made colours: the renderer's own white, black, yellow and green, and two more. */
export const CAPTION_SWATCHES: readonly { color: string; name: string }[] = [
  { color: "#FFFFFF", name: "White" },
  { color: "#000000", name: "Black" },
  { color: "#FFE600", name: "Yellow" },
  { color: "#4ADE80", name: "Green" },
  { color: "#22D3EE", name: "Cyan" },
  { color: "#F472B6", name: "Pink" },
];

type ColorField = "text_color" | "stroke_color" | "highlight_color";

const COLOR_ROWS: readonly { field: ColorField; label: string }[] = [
  { field: "text_color", label: "Text" },
  { field: "stroke_color", label: "Outline" },
  { field: "highlight_color", label: "Highlight" },
];

const PLACEMENT_LABELS: Readonly<Record<CaptionPlacement, string>> = {
  top: "Top",
  center: "Middle",
};

/** What a colour row's "Style default" shows: the style's own colour, or none. */
function styleColor(field: ColorField, style: CaptionStyle): string | null {
  if (field === "text_color") return STYLE_TEXT_COLOR;
  if (field === "stroke_color")
    // `boxed` has no outline of its own (its text sits on a dark box).
    return style === "boxed" ? null : STYLE_STROKE_COLOR;
  return litColor(style, null);
}

/** The swatch's name for a colour: "Yellow", or the hex code of a custom one. */
export function colorName(color: string): string {
  return (
    CAPTION_SWATCHES.find((swatch) => swatch.color === color.toUpperCase())
      ?.name ?? color.toUpperCase()
  );
}

/**
 * Notes on choices that don't do what they seem to (each a short sentence, none when all's well):
 * a lit word the same colour as the text (it won't stand out), and a placement that puts the
 * captions over the facecam in a split layout, unless the clip shows no facecam (`facecam`
 * false: none was found, so the render falls back, or every part is framed without one).
 */
export function captionOptionNotes(
  style: CaptionStyle,
  options: CaptionOptions | null,
  layout: SetupLayout | null,
  facecam = true,
): string[] {
  const notes: string[] = [];
  const lit = litColor(style, options);
  const text = options?.text_color ?? STYLE_TEXT_COLOR;
  if (lit && lit.toUpperCase() === text.toUpperCase()) {
    notes.push(
      style === "karaoke"
        ? "The spoken words are the same colour as the rest, so they won't light up."
        : "The highlighted word is the same colour as the text, so it won't stand out.",
    );
  }
  const placement = options?.placement ?? null;
  if (!facecam) return notes;
  if (layout === "stacked" && placement === "top") {
    // Top hangs the captions 300 px down the 1920 px frame: inside the facecam pane (its top
    // 35 % by default), across the streamer at about chest height.
    notes.push(
      "On Split facecam, Top puts the captions on the facecam, across the streamer; Default keeps them on the content.",
    );
  }
  if (layout === "screenshare" && placement === "center") {
    notes.push(
      "On Screen share, Middle puts the captions over the facecam; Default keeps them on the seam above it.",
    );
  }
  return notes;
}

/**
 * A round colour chip: a fill, or the "none" slash for a style that has no such colour. The
 * "Style default" chip (`dashed`) is a dashed ring around a small dot of the style's colour, so
 * it never reads as a second White or Yellow beside the real one.
 */
function Chip({
  color,
  selected,
  dashed = false,
}: {
  color: string | null;
  selected: boolean;
  dashed?: boolean;
}) {
  if (dashed) {
    return (
      <span
        aria-hidden="true"
        className={`relative flex size-5 items-center justify-center overflow-hidden rounded-full border border-dashed border-ink-secondary bg-surface-control @lg:size-7 ${
          selected ? "outline-2 outline-offset-2 outline-primary" : ""
        }`}
      >
        {color === null ? (
          <span className="absolute h-px w-[140%] rotate-45 bg-ink-secondary" />
        ) : (
          <span
            className="size-2 rounded-full border border-white/40 @lg:size-2.5"
            style={{ backgroundColor: color }}
          />
        )}
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`relative flex size-5 items-center justify-center overflow-hidden rounded-full @lg:size-7 ${
        dashed
          ? "border border-dashed border-ink-secondary"
          : "border border-white/25"
      } ${selected ? "outline-2 outline-offset-2 outline-primary" : ""}`}
      style={color ? { backgroundColor: color } : undefined}
    >
      {color === null && (
        <span className="absolute h-px w-[140%] rotate-45 bg-ink-secondary" />
      )}
      {selected && (
        <CheckIcon
          className="size-3.5 drop-shadow-[0_0_1px_rgb(0_0_0)]"
          strokeWidth={3}
          style={{
            color: color && luminance(color) > 0.6 ? "#0e0e10" : "#ffffff",
          }}
        />
      )}
    </span>
  );
}

/** Relative luminance (0–1) of `#RRGGBB`, to put a readable check on a chip. */
function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [16, 8, 0].map((shift) => ((value >> shift) & 255) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * A chip's hit area: the chip itself with a little room on a desktop, 40px on a phone (below
 * Tailwind's `sm`), where it's tapped. The visible chip stays small and centred in it.
 */
const CHIP_TARGET = `flex shrink-0 items-center justify-center rounded-full p-0.5 max-sm:size-10 max-sm:p-0 ${FOCUS_RING}`;

/**
 * One colour: "Style default" (the style's own colour), the ready-made colours and a custom
 * colour. The first seven are a radio group (one Tab stop, arrows move and select); the custom
 * colour is a button that opens the browser's colour picker, marked chosen while it holds a
 * colour none of the chips has.
 */
function ColorRow({
  field,
  label,
  style,
  value,
  onChange,
}: {
  field: ColorField;
  label: string;
  style: CaptionStyle;
  value: string | null;
  onChange: (color: string | null) => void;
}) {
  const labelId = useId();
  const pickerRef = useRef<HTMLInputElement | null>(null);
  const own = styleColor(field, style);
  const current = value?.toUpperCase() ?? null;
  const custom =
    current !== null &&
    !CAPTION_SWATCHES.some((swatch) => swatch.color === current);
  const values: (string | null)[] = [
    null,
    ...CAPTION_SWATCHES.map((swatch) => swatch.color),
  ];
  // With a custom colour no chip is chosen: Tab lands on "Style default".
  const tabbable = custom ? null : current;
  const defaultName = own
    ? `Style default (${colorName(own)})`
    : "Style default (none)";
  // Named for what it does, and for the colour only once one is chosen (an input of type
  // `color` always holds one, which a screen reader would read out as if it were chosen).
  const customName = `Custom ${label.toLowerCase()} colour${custom ? `: ${current}` : ""}`;
  function openPicker() {
    const picker = pickerRef.current;
    if (!picker) return;
    try {
      picker.showPicker();
    } catch {
      picker.click();
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5 @lg:flex-row @lg:items-center @lg:gap-3">
      <span id={labelId} className="text-sm text-ink-secondary @lg:w-20">
        {label}
      </span>
      <div className="flex flex-wrap items-center gap-1 max-sm:gap-0 @lg:gap-1.5">
        <div
          role="radiogroup"
          aria-labelledby={labelId}
          onKeyDown={(event: KeyboardEvent<HTMLDivElement>) =>
            handleRovingKey(event, values, tabbable, onChange)
          }
          className="flex flex-wrap items-center gap-1 max-sm:gap-0 @lg:gap-1.5"
        >
          {values.map((color) => {
            const selected = !custom && color === current;
            const name = color === null ? defaultName : colorName(color);
            return (
              <button
                key={color ?? "default"}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={name}
                title={name}
                tabIndex={color === tabbable ? 0 : -1}
                onClick={() => onChange(color)}
                className={CHIP_TARGET}
              >
                <Chip
                  color={color ?? own}
                  selected={selected}
                  dashed={color === null}
                />
              </button>
            );
          })}
        </div>
        <button
          type="button"
          aria-label={customName}
          title={custom ? `Custom: ${current}` : "Custom colour"}
          onClick={openPicker}
          className={`relative ${CHIP_TARGET}`}
        >
          <span
            aria-hidden="true"
            className={`flex size-5 items-center justify-center rounded-full border border-white/25 @lg:size-7 ${
              custom ? "outline-2 outline-offset-2 outline-primary" : ""
            }`}
            style={{
              background: custom
                ? (current ?? undefined)
                : "conic-gradient(#f87171, #facc15, #4ade80, #22d3ee, #a78bfa, #f472b6, #f87171)",
            }}
          >
            {custom && current && (
              <CheckIcon
                className="size-3.5"
                strokeWidth={3}
                style={{
                  color: luminance(current) > 0.6 ? "#0e0e10" : "#ffffff",
                }}
              />
            )}
          </span>
          {/* The browser's picker, opened by the button; out of the tab order and unnamed, so
              assistive technology meets only the button. */}
          <input
            ref={pickerRef}
            type="color"
            tabIndex={-1}
            aria-hidden="true"
            data-testid={`custom-${field}`}
            value={(current ?? own ?? "#FFFFFF").toLowerCase()}
            onChange={(event) => onChange(event.target.value.toUpperCase())}
            className="pointer-events-none absolute inset-0 size-full opacity-0"
          />
        </button>
      </div>
    </div>
  );
}

// No "Bottom" (#353): it was where four of the five styles already sit, so it looked like Default.
const PLACEMENT_CHOICES: readonly (CaptionPlacement | null)[] = [
  null,
  "top",
  "center",
];

/** A 9:16 frame with the caption's bar where `placement` puts it; dashed for the style's own. */
function PlacementIcon({ placement }: { placement: CaptionPlacement | null }) {
  const y = placement === "top" ? 4.5 : placement === "center" ? 8 : 11.5;
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      // Only where the segments have room for the name beside it: the name always shows.
      className="hidden size-4 shrink-0 @xs/rows:block"
    >
      <rect x="4" y="1" width="8" height="14" rx="1.6" opacity="0.7" />
      <path
        d={`M6 ${y}h4`}
        strokeWidth={2}
        strokeDasharray={placement === null ? "1.2 1.6" : undefined}
      />
    </svg>
  );
}

/**
 * Where captions sit: the style's own height ("Default"), top or middle (§ 6.6a). Three
 * equal segments, each named (a little smaller in the editor's narrow panel), with an icon of
 * where the caption goes beside the name where there's room for both. A radio group: one Tab
 * stop, arrows move and select. With a dragged height (`custom`) none is checked and Default
 * stays the Tab stop.
 */
function PlacementChoice({
  value,
  custom = false,
  onChange,
}: {
  value: CaptionPlacement | null;
  /** The caption was dragged to its own height (`placement_y`); no preset is selected. */
  custom?: boolean;
  onChange: (placement: CaptionPlacement | null) => void;
}) {
  const labelId = useId();
  const tabbable = custom ? null : value;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 @lg:flex-row @lg:items-center @lg:gap-3">
      <span id={labelId} className="text-sm text-ink-secondary @lg:w-20">
        Placement
      </span>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) =>
          handleRovingKey(event, PLACEMENT_CHOICES, tabbable, onChange)
        }
        className="grid w-full max-w-sm grid-cols-3 gap-0.5 rounded-pill bg-surface-control p-0.5"
      >
        {PLACEMENT_CHOICES.map((placement) => {
          const selected = !custom && placement === value;
          const name =
            placement === null ? "Default" : PLACEMENT_LABELS[placement];
          return (
            <button
              key={placement ?? "default"}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={name}
              // The style's own height: Screen share's seam, Minimal a little lower.
              title={
                placement === null ? "Default: the style's own height" : name
              }
              tabIndex={placement === tabbable ? 0 : -1}
              onClick={() => onChange(placement)}
              className={`flex h-7 min-w-0 items-center justify-center gap-1 rounded-pill px-1 text-xs transition-colors duration-150 max-sm:h-10 @xs/rows:px-1.5 @xs/rows:text-sm ${FOCUS_RING} ${
                selected
                  ? "bg-surface-elevated font-medium text-ink-primary"
                  : "text-ink-secondary hover:text-ink-primary"
              }`}
            >
              <PlacementIcon placement={placement} />
              <span aria-hidden="true" className="truncate">
                {name}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** The shares of the frame height a dragged caption can sit at (percent from the top). */
const POSITION_MIN_PERCENT = 5;
const POSITION_MAX_PERCENT = 95;
const POSITION_STEP_PERCENT = 5;

/** A dragged caption's height, clamped on screen and rounded to whole percents. */
function clampPositionShare(share: number): number {
  const percent = Math.min(
    POSITION_MAX_PERCENT,
    Math.max(POSITION_MIN_PERCENT, share * 100),
  );
  return Math.round(percent) / 100;
}

/**
 * The live preview: the layout's example picture (the highlights video's 16:9 frame when
 * `layout` is null) with the sample caption in the chosen colours, where the renderer puts it.
 * The highlights frame's unplaced captions sit near the bottom (90 % down), as the renderer
 * puts them; a clip keeps its style's height. With `onPositionChange` the preview is a
 * vertical slider: drag the caption up or down, or focus it and use ↑/↓ (Home/End for the ends).
 */
export function CaptionOptionsPreview({
  style,
  options,
  layout,
  onPositionChange,
  className = "",
}: {
  style: CaptionStyle;
  options: CaptionOptions | null;
  /** The clips' layout, or null for the 16:9 highlights video. */
  layout: SetupLayout | null;
  /** When given, dragging or arrow keys set the caption's centre as a 0–1 share of the height. */
  onPositionChange?: (positionY: number) => void;
  className?: string;
}) {
  const wide = layout === null;
  const centerY = wide
    ? 90
    : layout === "screenshare"
      ? screenshareTopFraction(null) * 100
      : 74;
  const minimalBottom = wide || layout === "screenshare" ? null : 19.3;
  const samplePosition = captionSamplePosition({
    style,
    placement: options?.placement,
    placementY: options?.placement_y ?? null,
    centerY,
    minimalBottom,
  });
  const percentFromTop =
    samplePosition.edge === "bottom"
      ? 100 - samplePosition.percent
      : samplePosition.percent;
  const sliderPercent = Math.round(percentFromTop);
  // The slider covers the renderer's clamped positions and the range the drag reaches (5–95 %).
  const bounds = placementYBounds(style);
  const sliderMin = Math.min(
    POSITION_MIN_PERCENT,
    Math.round(bounds.min * 100),
  );
  const sliderMax = Math.max(
    POSITION_MAX_PERCENT,
    Math.round(bounds.max * 100),
  );
  const interactive = onPositionChange !== undefined;
  const dragging = useRef(false);
  function positionAt(event: PointerEvent<HTMLDivElement>): number | null {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return null;
    return clampPositionShare((event.clientY - rect.top) / rect.height);
  }
  return (
    <div
      data-testid="caption-options-preview"
      aria-hidden={interactive ? undefined : "true"}
      role={interactive ? "slider" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive ? "Caption position" : undefined}
      aria-orientation={interactive ? "vertical" : undefined}
      aria-valuemin={interactive ? sliderMin : undefined}
      aria-valuemax={interactive ? sliderMax : undefined}
      aria-valuenow={interactive ? sliderPercent : undefined}
      aria-valuetext={
        interactive ? `${sliderPercent}% from the top` : undefined
      }
      onPointerDown={
        interactive
          ? (event) => {
              if (typeof event.button === "number" && event.button !== 0)
                return;
              dragging.current = true;
              event.currentTarget.focus();
              if (typeof event.currentTarget.setPointerCapture === "function") {
                event.currentTarget.setPointerCapture(event.pointerId);
              }
            }
          : undefined
      }
      onPointerMove={
        interactive
          ? (event) => {
              if (!dragging.current) return;
              const share = positionAt(event);
              if (share !== null) onPositionChange(share);
            }
          : undefined
      }
      onPointerUp={
        interactive
          ? (event) => {
              dragging.current = false;
              if (
                typeof event.currentTarget.releasePointerCapture === "function"
              ) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            }
          : undefined
      }
      onPointerCancel={
        interactive ? () => (dragging.current = false) : undefined
      }
      onKeyDown={
        interactive
          ? (event) => {
              let percent: number;
              if (event.key === "ArrowUp") {
                percent = sliderPercent - POSITION_STEP_PERCENT;
              } else if (event.key === "ArrowDown") {
                percent = sliderPercent + POSITION_STEP_PERCENT;
              } else if (event.key === "Home") {
                percent = POSITION_MIN_PERCENT;
              } else if (event.key === "End") {
                percent = POSITION_MAX_PERCENT;
              } else {
                return;
              }
              event.preventDefault();
              onPositionChange(clampPositionShare(percent / 100));
            }
          : undefined
      }
      className={`[container-type:size] relative shrink-0 overflow-hidden rounded-control bg-black ${
        wide ? "aspect-video" : "aspect-[9/16]"
      } ${
        interactive
          ? `cursor-ns-resize touch-none select-none ${FOCUS_RING}`
          : ""
      } ${className}`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={wide ? LAYOUT_EXAMPLE_FRAME_SRC : layoutPreviewSrc(layout)}
        alt=""
        draggable={false}
        decoding="async"
        className="absolute inset-0 size-full object-cover opacity-80"
      />
      {/* The renderer's size (84 of 1920 high) on a clip; on the small 16:9 picture the words
          are drawn about twice their size, so the colours can be seen. */}
      <span
        className={`absolute inset-0 ${wide ? "text-[4.5cqw]" : "text-[7.8cqw]"}`}
      >
        <CaptionSample
          style={style}
          options={options}
          centerY={centerY}
          minimalBottom={minimalBottom}
        />
      </span>
    </div>
  );
}

/**
 * Caption colours and placement (§ 6.6a) for a caption `style`: text, outline and highlight
 * colours, each with "Style default" first, and the placement, with a live preview (unless
 * `preview` is off: the clip editor's canvas is its preview). `value` is what's saved (null:
 * the style's own look); every change comes back normalized like the server keeps it.
 * `unsupported` (an older server, `Health.caption_options` false) shows the reason instead.
 */
export function CaptionOptionsControl({
  style,
  value,
  onChange,
  layout,
  preview = true,
  positionDraggable = false,
  facecam = true,
  disabled = false,
  unsupported = false,
  className = "",
}: {
  style: CaptionStyle;
  value: CaptionOptions | null;
  onChange: (next: CaptionOptions | null) => void;
  /** The clips' layout, for the preview and its notes; null for the highlights video. */
  layout: SetupLayout | null;
  preview?: boolean;
  /**
   * The preview is also a vertical slider: dragging the caption (or arrow keys) sets
   * `placement_y` (the highlights dialog's 16:9 preview). Default off.
   */
  positionDraggable?: boolean;
  /** Whether the clip shows a facecam (the editor knows from its framing); notes depend on it. */
  facecam?: boolean;
  /** Captions are off: shown faded and out of the tab order. */
  disabled?: boolean;
  unsupported?: boolean;
  className?: string;
}) {
  const options = normalizedCaptionOptions(value);
  const set = (change: Partial<CaptionOptions>) =>
    onChange(normalizedCaptionOptions({ ...(options ?? {}), ...change }));
  const notes = captionOptionNotes(style, options, layout, facecam);
  const draggedHeight =
    options?.placement == null && typeof options?.placement_y === "number";
  if (unsupported) {
    return (
      <p
        data-testid="caption-options-unsupported"
        className={`text-sm text-pretty text-ink-tertiary ${className}`}
      >
        Caption colours and placement need a newer AutoClipper server. Update it
        and restart to choose them.
      </p>
    );
  }
  return (
    <div
      role="group"
      aria-label="Caption colours and placement"
      data-testid="caption-options"
      inert={disabled}
      className={`@container flex min-w-0 flex-col gap-3 transition-opacity duration-150 ${
        disabled ? "opacity-45" : ""
      } ${className}`}
    >
      <div
        className={`flex min-w-0 gap-3 @lg:gap-5 ${
          // A picture goes above the rows until there's room beside them: the wide highlights
          // one up to 32rem, a 9:16 one up to 28rem (a phone, whose chips are bigger to tap, and
          // the editor's narrow panel without a video).
          preview && layout === null
            ? "flex-col @lg:flex-row @lg:items-start"
            : "flex-col @md:flex-row @md:items-start"
        }`}
      >
        {preview && (
          <CaptionOptionsPreview
            style={style}
            options={options}
            layout={layout}
            onPositionChange={
              positionDraggable
                ? (positionY) =>
                    set({ placement: null, placement_y: positionY })
                : undefined
            }
            className={layout === null ? "w-48 @lg:w-52" : "w-16 @lg:w-36"}
          />
        )}
        <div className="@container/rows flex min-w-0 flex-1 flex-col gap-3">
          {COLOR_ROWS.map(({ field, label }) => (
            <ColorRow
              key={field}
              field={field}
              label={label}
              style={style}
              value={options?.[field] ?? null}
              onChange={(color) => set({ [field]: color })}
            />
          ))}
          <PlacementChoice
            value={options?.placement ?? null}
            custom={draggedHeight}
            onChange={(placement) => set({ placement, placement_y: null })}
          />
        </div>
      </div>
      <div className="flex min-h-5 flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div role="status" className="flex min-w-0 flex-col gap-0.5">
          {notes.map((note) => (
            <p key={note} className="text-sm text-pretty text-status-warning">
              {note}
            </p>
          ))}
        </div>
        {options && (
          <button
            type="button"
            onClick={() => onChange(null)}
            // Right-aligned on its own line too, when a long note above pushes it down.
            className={`ml-auto shrink-0 rounded-control text-sm text-ink-secondary underline-offset-2 hover:text-ink-primary hover:underline ${FOCUS_RING}`}
          >
            Reset colours and placement
          </button>
        )}
      </div>
    </div>
  );
}
