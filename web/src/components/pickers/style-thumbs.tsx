// The picture thumbnails of the layout and caption-style pickers (setup page, settings), drawn in
// CSS so they need no image files: a sample of each caption style (contract § 6.6) and a diagram
// of each 9:16 layout (§ 6.1).

import type { CaptionStyle } from "@/lib/api/types";
import type { SetupLayout } from "@/lib/profiles";

/** A thin black outline around white caption text. */
const STROKE = "[-webkit-text-stroke:2px_#000] [paint-order:stroke_fill]";

/**
 * Sample words in `style`, as the renderer draws it (§ 6.6), on a plain dark card: large enough
 * that each style reads differently at thumbnail size. `compact` (a short landscape tile) sits
 * the words a little below the middle, and the big Bold words a size smaller, clear of the
 * picker's check mark in the top-right corner.
 */
export function CaptionStyleThumb({
  style,
  compact = false,
}: {
  style: CaptionStyle;
  compact?: boolean;
}) {
  const middle = compact ? "top-[62%]" : "top-1/2";
  const centered = `absolute inset-x-1.5 ${middle} -translate-y-1/2 text-center leading-[1.1]`;
  return (
    <span
      aria-hidden="true"
      className="absolute inset-0 overflow-hidden bg-[#26262b]"
    >
      {style === "classic" && (
        <span
          className={`${centered} text-[13px] font-bold text-white ${STROKE}`}
        >
          What a play
        </span>
      )}
      {style === "bold" && (
        <span
          className={`${centered} ${
            compact ? "text-[13px]" : "text-[15px]"
          } font-black tracking-tight text-white uppercase [-webkit-text-stroke:3px_#000] [paint-order:stroke_fill]`}
        >
          What a <span className="text-[#facc15]">play</span>
        </span>
      )}
      {style === "karaoke" && (
        <span className={`${centered} text-[13px] font-bold ${STROKE}`}>
          <span className="text-white">What </span>
          <span className="text-[#7dd3fc]">a</span>
          <span className="text-white/40"> play</span>
        </span>
      )}
      {style === "boxed" && (
        <span
          className={`absolute inset-x-1 ${middle} flex -translate-y-1/2 justify-center`}
        >
          <span className="rounded-[5px] bg-black px-1.5 py-1 text-center text-[12px] leading-[1.15] font-semibold text-white">
            What a play
          </span>
        </span>
      )}
      {style === "minimal" && (
        <span className="absolute inset-x-2 bottom-[16%] text-center text-[11px] leading-tight font-medium text-white/95 [text-shadow:0_1px_2px_rgb(0_0_0/0.7)]">
          What a play
        </span>
      )}
    </span>
  );
}

// The two pieces of the diagrams. Each is a positioned box (`absolute …` placed in the frame,
// or `relative` as a flex item); its drawing is placed inside it.

/** Gameplay: a stand-in game scene (sky, horizon, a crosshair). */
function Gameplay({ className }: { className: string }) {
  return (
    <span className={`overflow-hidden bg-[#2f3a4a] ${className}`}>
      <span className="absolute inset-x-0 bottom-0 h-2/5 bg-[#3c4a3a]" />
      <span className="absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/60" />
    </span>
  );
}

/** The streamer's webcam: a head and shoulders. */
function Facecam({ className }: { className: string }) {
  return (
    <span className={`overflow-hidden bg-[#3a3340] ${className}`}>
      <span className="absolute top-[22%] left-1/2 aspect-square w-[28%] -translate-x-1/2 rounded-full bg-[#7c7088]" />
      <span className="absolute -bottom-[18%] left-1/2 aspect-square w-[62%] -translate-x-1/2 rounded-full bg-[#5d5468]" />
    </span>
  );
}

/** A 9:16 diagram of `layout`. */
export function LayoutThumb({ layout }: { layout: SetupLayout }) {
  return (
    <span
      aria-hidden="true"
      className="absolute inset-0 overflow-hidden bg-black"
    >
      {layout === "stacked" && (
        <>
          <Facecam className="absolute inset-x-0 top-0 h-[38%]" />
          <Gameplay className="absolute inset-x-0 top-[38%] bottom-0 border-t border-black" />
        </>
      )}
      {layout === "center_crop" && <Gameplay className="absolute inset-0" />}
      {layout === "fit" && (
        <>
          <Gameplay className="absolute inset-0 scale-125 opacity-40 blur-[3px]" />
          <Gameplay className="absolute inset-x-0 top-1/2 aspect-video -translate-y-1/2" />
        </>
      )}
      {layout === "screenshare" && (
        // The 16:9 screen across the top and the facecam filling the rest, whatever the
        // frame's shape (9:16 in a picker, 3:4 in a phone's smaller thumbnails).
        <span className="absolute inset-0 flex flex-col">
          <Gameplay className="relative aspect-video w-full shrink-0" />
          <Facecam className="relative min-h-0 flex-1 border-t border-black" />
        </span>
      )}
    </span>
  );
}
