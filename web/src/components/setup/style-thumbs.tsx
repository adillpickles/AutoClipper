// The setup page's picture thumbnails, drawn in CSS so they need no image files: a sample of each
// caption style (contract § 6.6) and a diagram of each 9:16 layout (§ 6.1).

import type { CaptionStyle } from "@/lib/api/types";
import type { SetupLayout } from "@/lib/profiles";

/** A dim, blurry stand-in for a stream frame behind the caption samples. */
function Scene() {
  return (
    <span aria-hidden="true" className="absolute inset-0 bg-[#202027]">
      <span className="absolute inset-x-0 top-0 h-3/5 bg-[#2b2b34]" />
      <span className="absolute top-[18%] left-[22%] size-6 rounded-full bg-[#3a3a46]" />
      <span className="absolute top-[42%] left-[12%] h-8 w-3/4 rounded-t-[40%] bg-[#33333e]" />
    </span>
  );
}

const OUTLINE =
  "[text-shadow:0_0_2px_#000,0_0_2px_#000,0_1px_2px_#000] [paint-order:stroke_fill]";

/** Sample text in `style`, as the renderer draws it (§ 6.6), over a stand-in frame. */
export function CaptionStyleThumb({ style }: { style: CaptionStyle }) {
  return (
    <span aria-hidden="true" className="absolute inset-0 overflow-hidden">
      <Scene />
      {style === "classic" && (
        <span
          className={`absolute inset-x-1.5 bottom-[30%] text-center text-[11px] leading-tight font-semibold text-white ${OUTLINE}`}
        >
          No way he hit that
        </span>
      )}
      {style === "bold" && (
        <span className="absolute inset-x-1 bottom-[28%] text-center text-[13px] leading-[1.05] font-black tracking-tight text-white uppercase [-webkit-text-stroke:2.5px_#000] [paint-order:stroke_fill]">
          No way he <span className="text-[#facc15]">hit</span> that
        </span>
      )}
      {style === "karaoke" && (
        <span
          className={`absolute inset-x-1.5 bottom-[30%] text-center text-[11px] leading-tight font-bold ${OUTLINE}`}
        >
          <span className="text-white">No way he </span>
          <span className="text-[#7dd3fc]">hit</span>
          <span className="text-white/45"> that</span>
        </span>
      )}
      {style === "boxed" && (
        <span className="absolute inset-x-1.5 bottom-[28%] flex justify-center">
          <span className="rounded-[5px] bg-black/85 px-1.5 py-0.5 text-center text-[10px] leading-tight font-semibold text-white">
            No way he hit that
          </span>
        </span>
      )}
      {style === "minimal" && (
        <span className="absolute inset-x-2 bottom-[12%] text-center text-[9px] leading-tight font-medium text-white/95 [text-shadow:0_1px_2px_rgb(0_0_0/0.6)]">
          No way he hit that
        </span>
      )}
    </span>
  );
}

/** Gameplay: a stand-in game scene (sky, horizon, a crosshair). */
function Gameplay({ className = "" }: { className?: string }) {
  return (
    <span className={`absolute overflow-hidden bg-[#2f3a4a] ${className}`}>
      <span className="absolute inset-x-0 bottom-0 h-2/5 bg-[#3c4a3a]" />
      <span className="absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/60" />
    </span>
  );
}

/** The streamer's webcam: a head and shoulders. */
function Facecam({ className = "" }: { className?: string }) {
  return (
    <span className={`absolute overflow-hidden bg-[#3a3340] ${className}`}>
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
          <Facecam className="inset-x-0 top-0 h-[38%]" />
          <Gameplay className="inset-x-0 top-[38%] bottom-0 border-t border-black" />
        </>
      )}
      {layout === "center_crop" && <Gameplay className="inset-0" />}
      {layout === "fit" && (
        <>
          <Gameplay className="inset-0 scale-125 opacity-40 blur-[3px]" />
          <Gameplay className="inset-x-0 top-1/2 aspect-video -translate-y-1/2" />
        </>
      )}
      {layout === "screenshare" && (
        <>
          <Gameplay className="inset-x-0 top-0 aspect-video" />
          <Facecam className="inset-x-0 top-[31.6%] bottom-0 border-t border-black" />
        </>
      )}
    </span>
  );
}
