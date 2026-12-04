"use client";

// The clip's own captions over the editor's preview (§ 6.9): the line its render burned in at
// the playhead, in the chosen style, read from the lead video every animation frame while it
// plays (`useLiveTime`), so the words keep up with the speech. Only this small component
// re-renders each frame.

import { CaptionSample } from "@/components/pickers/style-samples";
import type {
  CaptionLine,
  CaptionOptions,
  CaptionStyle,
} from "@/lib/api/types";

import { useLiveTime } from "./timeline/live-time";

/** The words of the editor's sample caption: neutral, so they never read as the clip's own. */
export const SAMPLE_CAPTION_WORDS: readonly string[] = [
  "Your",
  "words",
  "here",
];

export interface ShownCaption {
  words: string[];
  /** Which words the style lights at this moment (empty for none). */
  lit: number[];
}

/**
 * The line on screen at `timeS` (VOD seconds) and the words lit then, the way the renderer
 * lights them (`autoclipper.export.captions`): `karaoke` every word whose start has passed;
 * the other styles the word being spoken, the first from the line's start. Null between lines.
 */
export function captionAt(
  lines: readonly CaptionLine[],
  timeS: number,
  style: CaptionStyle,
): ShownCaption | null {
  const line = lines.find(
    (item) => item.start_s <= timeS && timeS < item.end_s,
  );
  if (!line) return null;
  if (line.words.length === 0) {
    return { words: line.text.split(/\s+/).filter(Boolean), lit: [] };
  }
  const words = line.words.map((word) => word.text);
  const started = line.words
    .map((word, index) => (word.start_s <= timeS ? index : -1))
    .filter((index) => index >= 0);
  if (style === "karaoke") return { words, lit: started };
  return { words, lit: [started.length > 0 ? started[started.length - 1] : 0] };
}

/** The clip's caption at the playhead, placed like the renderer places it; nothing between lines. */
export function LiveCaption({
  lines,
  lead,
  mediaStartS,
  playing,
  playheadS,
  style,
  options,
  centerY,
  minimalBottom,
}: {
  lines: readonly CaptionLine[];
  lead: HTMLVideoElement | null;
  mediaStartS: number;
  playing: boolean;
  playheadS: number;
  style: CaptionStyle;
  options: CaptionOptions | null;
  centerY: number;
  minimalBottom: number | null;
}) {
  const timeS = useLiveTime(lead, mediaStartS, playing, playheadS);
  const shown = captionAt(lines, timeS, style);
  if (!shown) return null;
  return (
    <CaptionSample
      style={style}
      options={options}
      centerY={centerY}
      minimalBottom={minimalBottom}
      words={shown.words}
      lit={shown.lit}
    />
  );
}
