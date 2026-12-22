// Caption samples and layout icons at any size, for the pickers, the clip editor's canvas and
// its menus. The caption sample draws each style (contract § 6.6) with any caption options
// (§ 6.6a) the way the renderer does (`autoclipper.export.captions`, overview § 4.6): its
// colours, its outline and its lit word, in `em`, so the parent's font size scales it.
// `CaptionStyleThumb` in `style-thumbs.tsx` draws the same sample, so a style looks the same on
// a thumbnail, in the caption options' preview and over the editor's preview. The menu icons are
// small line drawings: each layout's split, as its example picture shows it, and each caption
// style's look.

import type { CSSProperties } from "react";

import type {
  CaptionOptions,
  CaptionPlacement,
  CaptionStyle,
} from "@/lib/api/types";
import type { SetupLayout } from "@/lib/profiles";

/** The renderer's own colours (overview § 4.6): white text, a black outline, the lit words. */
export const STYLE_TEXT_COLOR = "#FFFFFF";
export const STYLE_STROKE_COLOR = "#000000";
const STYLE_HIGHLIGHT_COLOR: Readonly<Record<CaptionStyle, string | null>> = {
  classic: null,
  bold: "#FFE600",
  karaoke: "#4ADE80",
  boxed: null,
  minimal: null,
};

/**
 * The colour a style lights its lit word in with these options: the option, else the style's
 * own (`bold`'s yellow, `karaoke`'s green), else none (`classic`, `boxed` and `minimal` light a
 * word only when a highlight colour is set).
 */
export function litColor(
  style: CaptionStyle,
  options: CaptionOptions | null | undefined,
): string | null {
  return options?.highlight_color ?? STYLE_HIGHLIGHT_COLOR[style];
}

/** `#RRGGBB` at `alpha`, for `minimal`'s half-transparent halo. */
function withAlpha(hex: string, alpha: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 255} ${(value >> 8) & 255} ${value & 255} / ${alpha})`;
}

/**
 * An outline of `width` (in `em`) around the text: CSS draws a stroke on both sides of the
 * glyph's edge, so it's twice the renderer's outline, painted under the fill.
 */
function outline(color: string, width: number): CSSProperties {
  return {
    WebkitTextStroke: `${width}em ${color}`,
    paintOrder: "stroke fill",
  };
}

/** The sample's words, and which of them each style lights at this moment of the line. */
const WORDS = ["What", "a", "play"] as const;
const LIT_WORDS: Readonly<Record<CaptionStyle, readonly number[]>> = {
  // The word being spoken.
  classic: [2],
  bold: [2],
  boxed: [2],
  minimal: [2],
  // Every word spoken so far: the last one is still to come.
  karaoke: [0, 1],
};

/**
 * Sample words in `style` with `options`, as the renderer draws them (§ 6.6, § 6.6a). Sizes
 * follow the renderer's (classic 84, bold 100, karaoke 88, boxed 72, minimal 64 at 1080×1920),
 * in `em`, so the parent's font size scales the whole sample. The caller positions it.
 * `words` and `lit` draw other words (a clip's own line) with those lit; by default the sample
 * line, lit the way each style lights it.
 */
export function CaptionSampleText({
  style,
  options = null,
  words: shown = WORDS,
  lit: litIndexes = LIT_WORDS[style],
}: {
  style: CaptionStyle;
  options?: CaptionOptions | null;
  words?: readonly string[];
  lit?: readonly number[];
}) {
  const text = options?.text_color ?? STYLE_TEXT_COLOR;
  const stroke = options?.stroke_color ?? STYLE_STROKE_COLOR;
  const lit = litColor(style, options);
  const words = shown.map((word, index) => (
    <span
      key={index}
      data-lit={lit && litIndexes.includes(index) ? "" : undefined}
      style={lit && litIndexes.includes(index) ? { color: lit } : undefined}
    >
      {index > 0 ? " " : ""}
      {word}
    </span>
  ));
  switch (style) {
    case "bold":
      return (
        <span
          data-sample-style="bold"
          className="text-[1.15em] font-black tracking-tight uppercase"
          style={{ color: text, ...outline(stroke, 0.2) }}
        >
          {words}
        </span>
      );
    case "karaoke":
      return (
        <span
          data-sample-style="karaoke"
          className="text-[1.05em] font-bold"
          style={{ color: text, ...outline(stroke, 0.14) }}
        >
          {words}
        </span>
      );
    case "boxed":
      // No outline of its own; a stroke colour gives the text a thin one on the same box.
      return (
        <span
          data-sample-style="boxed"
          className="inline-block rounded-[0.32em] px-[0.45em] py-[0.22em] text-[0.88em] leading-[1.15] font-bold"
          style={{
            color: text,
            backgroundColor: "rgb(20 20 20 / 0.85)",
            ...(options?.stroke_color ? outline(stroke, 0.11) : {}),
          }}
        >
          {words}
        </span>
      );
    case "minimal":
      // Regular weight in a soft, half-transparent halo.
      return (
        <span
          data-sample-style="minimal"
          className="text-[0.8em] font-medium"
          style={{
            color: text,
            textShadow: `0 0 0.1em ${withAlpha(stroke, 0.5)}, 0 0 0.2em ${withAlpha(stroke, 0.5)}, 0 0.04em 0.04em ${withAlpha(stroke, 0.6)}`,
          }}
        >
          {words}
        </span>
      );
    default:
      return (
        <span
          data-sample-style="classic"
          className="font-bold"
          style={{ color: text, ...outline(stroke, 0.16) }}
        >
          {words}
        </span>
      );
  }
}

/** Where a placed caption sits (§ 6.6a), as a share of the frame's height (overview § 4.6). */
export const PLACEMENT_SHARE = {
  /** `top` hangs the text 300 px below the top of 1920 (169 of 1080 on the highlights video). */
  top: 300 / 1920,
} as const;

/**
 * Each style's caption block at the renderer's 1920 px reference height: the text's height
 * (one row of the sample line; `boxed`'s box) and how far its outline, shadow and blur reach
 * past it (overview § 4.6).
 */
const CAPTION_BLOCK: Readonly<
  Record<CaptionStyle, { height: number; border: number }>
> = {
  classic: { height: 84, border: 7 + 2 },
  bold: { height: 100, border: 10 + 3 },
  karaoke: { height: 88, border: 6 + 2 },
  boxed: { height: 104, border: 0 },
  minimal: { height: 64, border: 3 + 2 + 3 },
};
const REFERENCE_HEIGHT = 1920;

/** The shares a `placement_y` can sit at with its caption block inside the frame. */
export function placementYBounds(style: CaptionStyle): {
  min: number;
  max: number;
} {
  const { height, border } = CAPTION_BLOCK[style];
  const edge = (height / 2 + border) / REFERENCE_HEIGHT;
  return { min: edge, max: 1 - edge };
}

/** `placement_y` clamped as the renderer clamps the block (`_position_y_anchor`). */
export function clampedPlacementY(
  style: CaptionStyle,
  placementY: number,
): number {
  const { min, max } = placementYBounds(style);
  return Math.min(max, Math.max(min, placementY));
}

/** Where the sample's box goes in its frame: its top, middle or bottom edge, in percent. */
export type SamplePosition =
  | { edge: "top"; percent: number }
  | { edge: "center"; percent: number }
  | { edge: "bottom"; percent: number };

/**
 * Where the renderer puts a caption in a frame. A `placement` puts every style in the same place
 * (top or middle, § 6.6a), and `placementY` (a share of the frame height from the top, 0–1)
 * centres the block there; without either each style keeps its own height: centred on
 * `centerY` (a percentage from the top), and `minimal` with its bottom `minimalBottom` percent
 * up, or on `centerY` too when that's null (Screen share's seam).
 */
export function captionSamplePosition({
  style,
  placement,
  placementY = null,
  centerY,
  minimalBottom,
}: {
  style: CaptionStyle;
  placement: CaptionPlacement | null | undefined;
  /** The dragged vertical centre, as a share of the frame height from the top (0–1). */
  placementY?: number | null;
  centerY: number;
  minimalBottom: number | null;
}): SamplePosition {
  if (placement === "top")
    return { edge: "top", percent: PLACEMENT_SHARE.top * 100 };
  if (placement === "center") return { edge: "center", percent: 50 };
  if (
    placementY !== null &&
    placementY !== undefined &&
    Number.isFinite(placementY)
  )
    return {
      edge: "center",
      percent: Math.round(clampedPlacementY(style, placementY) * 100),
    };
  if (style === "minimal" && minimalBottom !== null)
    return { edge: "bottom", percent: minimalBottom };
  return { edge: "center", percent: centerY };
}

/** A caption sample placed in its frame like the renderer places it (`captionSamplePosition`). */
export function CaptionSample({
  style,
  options = null,
  centerY,
  minimalBottom,
  className = "",
  words,
  lit,
}: {
  style: CaptionStyle;
  options?: CaptionOptions | null;
  /** The vertical centre of an unplaced caption, as a percentage from the top. */
  centerY: number;
  /** The bottom edge of unplaced `minimal` captions, in percent from the bottom; null centres it. */
  minimalBottom: number | null;
  className?: string;
  /** Other words to draw (a clip's own line); the sample line by default. */
  words?: readonly string[];
  /** Which of `words` are lit. */
  lit?: readonly number[];
}) {
  const position = captionSamplePosition({
    style,
    placement: options?.placement,
    placementY: options?.placement_y ?? null,
    centerY,
    minimalBottom,
  });
  return (
    <span
      aria-hidden="true"
      data-caption-edge={position.edge}
      className={`absolute inset-x-[6%] text-center leading-[1.1] ${
        position.edge === "center" ? "-translate-y-1/2" : ""
      } ${className}`}
      style={
        position.edge === "bottom"
          ? { bottom: `${position.percent}%` }
          : { top: `${position.percent}%` }
      }
    >
      <CaptionSampleText
        style={style}
        options={options}
        words={words}
        lit={lit}
      />
    </span>
  );
}

/**
 * A small icon of a caption style for menu rows (24px grid, `currentColor`): a 16:9 frame with
 * the caption drawn the way the style looks (a heavy bar for Bold, a lit first word for
 * Karaoke, a filled box for Boxed, a thin low line for Minimal). `null` is captions off: the
 * empty frame, struck through.
 */
export function CaptionGlyph({
  style,
  className = "size-4",
}: {
  style: CaptionStyle | null;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
    >
      <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
      {style === null && <path d="M4.5 20.5 19.5 3.5" />}
      {style === "classic" && <path d="M7.5 14.5h9" />}
      {style === "bold" && <path d="M7 14.5h10" strokeWidth={3.25} />}
      {style === "karaoke" && (
        <>
          <path d="M7.5 14.5h4" strokeWidth={2.25} />
          <path d="M14 14.5h2.5" strokeWidth={2.25} opacity="0.45" />
        </>
      )}
      {style === "boxed" && (
        <rect
          x="6.5"
          y="12"
          width="11"
          height="4.5"
          rx="1.25"
          fill="currentColor"
          stroke="none"
          opacity="0.7"
        />
      )}
      {style === "minimal" && (
        <path d="M9 16h6" strokeWidth={1.25} opacity="0.8" />
      )}
    </svg>
  );
}

/**
 * A small icon of `layout` for menu rows (24px grid, `currentColor`): a 9:16 outline with the
 * part the source video fills shaded, and the facecam drawn where the layout puts it.
 */
export function LayoutGlyph({
  layout,
  className = "size-4",
}: {
  layout: SetupLayout;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
    >
      <rect x="6.5" y="2.5" width="11" height="19" rx="2" />
      {layout === "stacked" && (
        <>
          <path
            d="M6.5 10h11v9.5a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2z"
            fill="currentColor"
            stroke="none"
            opacity="0.55"
          />
          <circle cx="12" cy="5.6" r="1.5" />
          <path d="M9.6 10a2.4 2.4 0 0 1 4.8 0" />
        </>
      )}
      {layout === "fit" && (
        <rect
          x="6.5"
          y="9"
          width="11"
          height="6"
          fill="currentColor"
          stroke="none"
          opacity="0.55"
        />
      )}
      {layout === "screenshare" && (
        <>
          <path
            d="M6.5 9h11V4.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2z"
            fill="currentColor"
            stroke="none"
            opacity="0.55"
          />
          <circle cx="12" cy="14" r="2" />
          <path d="M8.75 21.5a3.25 3.25 0 0 1 6.5 0" />
        </>
      )}
      {layout === "center_crop" && (
        <rect
          x="6.5"
          y="2.5"
          width="11"
          height="19"
          rx="2"
          fill="currentColor"
          stroke="none"
          opacity="0.55"
        />
      )}
    </svg>
  );
}
