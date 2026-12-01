// Caption samples and layout icons at any size, for the pickers, the clip editor's canvas and
// its menus. The caption sample draws each style (contract § 6.6) in `em`, so the parent's font
// size scales it; `CaptionStyleThumb` in `style-thumbs.tsx` draws the same sample, so a style
// looks the same on a thumbnail and over the preview. The menu icons are small line drawings:
// each layout's split, as its example picture shows it, and each caption style's look.

import type { CaptionStyle } from "@/lib/api/types";
import type { SetupLayout } from "@/lib/profiles";

/** A thin black outline around white caption text, in `em` so it scales with the text. */
const STROKE = "[-webkit-text-stroke:0.15em_#000] [paint-order:stroke_fill]";
const HEAVY_STROKE =
  "[-webkit-text-stroke:0.2em_#000] [paint-order:stroke_fill]";

/**
 * Sample words in `style`, as the renderer draws it (§ 6.6). Sizes are in `em`, so the parent's
 * font size scales the whole sample (a share of the canvas width in the clip editor). The
 * caller positions it.
 */
export function CaptionSampleText({ style }: { style: CaptionStyle }) {
  switch (style) {
    case "bold":
      return (
        <span
          className={`text-[1.15em] font-black tracking-tight text-white uppercase ${HEAVY_STROKE}`}
        >
          What a <span className="text-[#facc15]">play</span>
        </span>
      );
    case "karaoke":
      return (
        <span className={`font-bold ${STROKE}`}>
          <span className="text-white">What </span>
          <span className="text-[#7dd3fc]">a</span>
          <span className="text-white/40"> play</span>
        </span>
      );
    case "boxed":
      return (
        <span className="inline-block rounded-[0.38em] bg-black px-[0.5em] py-[0.33em] text-[0.92em] leading-[1.15] font-semibold text-white">
          What a play
        </span>
      );
    case "minimal":
      return (
        <span className="text-[0.85em] font-medium text-white/95 [text-shadow:0_0.08em_0.16em_rgb(0_0_0/0.7)]">
          What a play
        </span>
      );
    default:
      return (
        <span className={`font-bold text-white ${STROKE}`}>What a play</span>
      );
  }
}

/**
 * Where a caption sits in a frame: `minimal` lower down, the rest around `centerY` (a share of
 * the height from the top). With `minimalBottom` null, `minimal` is centred on `centerY` too.
 */
export function CaptionSample({
  style,
  centerY,
  minimalBottom,
  className = "",
}: {
  style: CaptionStyle;
  /** The vertical centre of every style but `minimal`, as a percentage from the top. */
  centerY: number;
  /** The bottom edge of `minimal` captions, as a percentage from the bottom; null centres them. */
  minimalBottom: number | null;
  className?: string;
}) {
  const lowered = style === "minimal" && minimalBottom !== null;
  return (
    <span
      aria-hidden="true"
      className={`absolute inset-x-[6%] text-center leading-[1.1] ${
        lowered ? "" : "-translate-y-1/2"
      } ${className}`}
      style={lowered ? { bottom: `${minimalBottom}%` } : { top: `${centerY}%` }}
    >
      <CaptionSampleText style={style} />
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
