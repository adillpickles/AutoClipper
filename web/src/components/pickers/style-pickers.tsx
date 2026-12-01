"use client";

// The layout and caption-style pickers, shared by the setup page, settings and the clip editor
// so a profile's layout and caption style look the same everywhere.

import type { ComponentProps } from "react";

import type { CaptionOptions, CaptionStyle } from "@/lib/api/types";
import {
  CAPTION_STYLE_LABELS,
  LAYOUT_DESCRIPTIONS,
  LAYOUT_LABELS,
  type SetupLayout,
} from "@/lib/profiles";

import { PreviewPicker } from "./preview-picker";
import { CaptionStyleThumb, LayoutThumb } from "./style-thumbs";

type PickerProps<T extends string> = Omit<
  ComponentProps<typeof PreviewPicker<T>>,
  "label" | "options"
>;

/**
 * The example picture of each of `layouts` (what the server renders, in picker order), with its
 * name and what it does: the selected layout's line under the pictures by default (`describe`).
 */
export function LayoutThumbPicker({
  layouts,
  label = "Layout",
  describe = "selected",
  ...rest
}: PickerProps<SetupLayout> & {
  layouts: readonly SetupLayout[];
  label?: string;
}) {
  return (
    <PreviewPicker
      label={label}
      describe={describe}
      options={layouts.map((layout) => ({
        value: layout,
        label: LAYOUT_LABELS[layout],
        description: LAYOUT_DESCRIPTIONS[layout],
        thumb: <LayoutThumb layout={layout} />,
      }))}
      {...rest}
    />
  );
}

/**
 * Sample words in each of `styles` (what the server renders), centred on a dark card and drawn in
 * `captionOptions`' colours: 3:4 cards by default, or `compact` landscape tiles where space is
 * short.
 */
export function CaptionStylePicker({
  styles,
  label = "Caption style",
  compact = false,
  captionOptions = null,
  ...rest
}: PickerProps<CaptionStyle> & {
  styles: readonly CaptionStyle[];
  label?: string;
  compact?: boolean;
  /** Caption colours (§ 6.6a): each sample is drawn in them, so the styles preview the look. */
  captionOptions?: CaptionOptions | null;
}) {
  return (
    <PreviewPicker
      label={label}
      aspect={compact ? "4/3" : "3/4"}
      thumbClassName={compact ? "w-[5.25rem]" : "w-[4.75rem]"}
      options={styles.map((style) => ({
        value: style,
        label: CAPTION_STYLE_LABELS[style],
        thumb: <CaptionStyleThumb style={style} options={captionOptions} />,
      }))}
      {...rest}
    />
  );
}
