// The picture thumbnails of the layout and caption-style pickers (setup page, settings, the clip
// editor): an example of each 9:16 layout (contract § 6.1) and a sample of each caption style
// (§ 6.6).

import type { CaptionOptions, CaptionStyle } from "@/lib/api/types";
import type { SetupLayout } from "@/lib/profiles";

import { CaptionSampleText } from "./style-samples";

/**
 * The example picture of `layout`: one drawn 16:9 frame (a made-up game with a facecam inset)
 * put through the layout with the renderer's geometry, so the four pictures differ the way the
 * exported clips do. `public/layouts/`, drawn by `scripts/make-layout-previews.mjs`.
 */
export function layoutPreviewSrc(layout: SetupLayout): string {
  return `/layouts/${layout}.webp`;
}

/** The 16:9 example frame the layout pictures are made from. */
export const LAYOUT_EXAMPLE_FRAME_SRC = "/layouts/frame.webp";

/**
 * The example picture of `layout`, filling its frame. A frame of another shape (3:4 on a
 * phone's smaller thumbnails) shows the whole picture, centred on black.
 */
export function LayoutThumb({ layout }: { layout: SetupLayout }) {
  return (
    <span aria-hidden="true" className="absolute inset-0 bg-black">
      {/* A small static picture: the image optimizer would add nothing. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={layoutPreviewSrc(layout)}
        alt=""
        draggable={false}
        decoding="async"
        data-layout={layout}
        className="size-full object-contain"
      />
    </span>
  );
}

/**
 * Sample words in `style`, as the renderer draws them (§ 6.6), in the middle of a plain dark
 * card, so every style sits in the same place at every size. The words scale with the card's
 * width (container units) but never below a readable 12px: a wide card shows them on one line,
 * a narrow one (the setup page's) wraps them onto two, still centred. `compact` is kept for
 * older callers; it no longer changes anything.
 */
export function CaptionStyleThumb({
  style,
  options = null,
}: {
  style: CaptionStyle;
  compact?: boolean;
  /** Caption colours (§ 6.6a) to draw it with: each style shows the colours chosen for it. */
  options?: CaptionOptions | null;
}) {
  return (
    <span
      aria-hidden="true"
      className="[container-type:size] absolute inset-0 overflow-hidden bg-[#26262b]"
    >
      <span
        data-caption-sample={style}
        className="absolute inset-x-1.5 top-1/2 -translate-y-1/2 text-center text-[max(12px,11cqw)] leading-[1.15] text-balance"
      >
        <CaptionSampleText style={style} options={options} />
      </span>
    </span>
  );
}
