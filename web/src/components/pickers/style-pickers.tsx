"use client";

// The layout and caption-style thumbnail pickers, shared by the setup page and settings so a
// profile's layout and caption style look the same everywhere.

import type { ComponentProps } from "react";

import { ThumbPicker } from "@/components/ui/thumb-picker";
import type { CaptionStyle } from "@/lib/api/types";
import {
  CAPTION_STYLE_LABELS,
  LAYOUT_LABELS,
  type SetupLayout,
} from "@/lib/profiles";

import { CaptionStyleThumb, LayoutThumb } from "./style-thumbs";

type PickerProps<T extends string> = Omit<
  ComponentProps<typeof ThumbPicker<T>>,
  "label" | "options"
>;

/** 9:16 layout diagrams for `layouts` (what the server renders, in picker order). */
export function LayoutThumbPicker({
  layouts,
  label = "Layout",
  ...rest
}: PickerProps<SetupLayout> & {
  layouts: readonly SetupLayout[];
  label?: string;
}) {
  return (
    <ThumbPicker
      label={label}
      options={layouts.map((layout) => ({
        value: layout,
        label: LAYOUT_LABELS[layout],
        thumb: <LayoutThumb layout={layout} />,
      }))}
      {...rest}
    />
  );
}

/** Sample words in each of `styles` (what the server renders). */
export function CaptionStylePicker({
  styles,
  label = "Caption style",
  ...rest
}: PickerProps<CaptionStyle> & {
  styles: readonly CaptionStyle[];
  label?: string;
}) {
  return (
    <ThumbPicker
      label={label}
      aspect="3/4"
      thumbClassName="w-[4.75rem]"
      options={styles.map((style) => ({
        value: style,
        label: CAPTION_STYLE_LABELS[style],
        thumb: <CaptionStyleThumb style={style} />,
      }))}
      {...rest}
    />
  );
}
