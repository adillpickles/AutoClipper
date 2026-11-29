"use client";

import type { MouseEvent } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { ChevronDownIcon, LayoutIcon } from "@/components/ui/icons";
import { Popover, usePopoverClose } from "@/components/ui/popover";
import { ThumbPicker } from "@/components/ui/thumb-picker";
import { LAYOUT_LABELS, type SetupLayout } from "@/lib/profiles";
import { PHONE_QUERY, useMediaQuery } from "@/lib/use-media-query";

import { LayoutThumb } from "./style-thumbs";

function LayoutChoices({
  layouts,
  value,
  onChange,
  phone,
}: {
  layouts: readonly SetupLayout[];
  value: SetupLayout;
  onChange: (layout: SetupLayout) => void;
  /** A 2 × 2 grid of shorter thumbnails instead of a row, so the picker fits a phone. */
  phone: boolean;
}) {
  const close = usePopoverClose();
  // Arrow keys move the choice; a click, Enter or Space on a thumbnail also closes the picker.
  function closeOnPick(event: MouseEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('[role="radio"]')) close();
  }
  return (
    <div className="flex flex-col gap-2.5" onClick={closeOnPick}>
      <p className="text-xs font-medium text-ink-secondary">Layout</p>
      <ThumbPicker
        label="Layout"
        value={value}
        onChange={onChange}
        layout={phone ? "grid" : "row"}
        columns={2}
        aspect={phone ? "3/4" : "9/16"}
        options={layouts.map((layout) => ({
          value: layout,
          label: LAYOUT_LABELS[layout],
          thumb: <LayoutThumb layout={layout} />,
        }))}
      />
    </div>
  );
}

/** "Layout: Split facecam ▾", opening a popover of layout thumbnails. */
export function LayoutPicker({
  layouts,
  value,
  onChange,
  disabled = false,
}: {
  layouts: readonly SetupLayout[];
  value: SetupLayout;
  onChange: (layout: SetupLayout) => void;
  disabled?: boolean;
}) {
  const phone = useMediaQuery(PHONE_QUERY);
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="text-ink-secondary">Layout</span>
      <Popover
        label="Layout"
        align="start"
        className={`max-w-[calc(100vw-1rem)] ${phone ? "w-52" : ""}`}
        trigger={(props) => (
          <button
            type="button"
            {...props}
            disabled={disabled}
            aria-label={`Layout: ${LAYOUT_LABELS[value]}`}
            className={`inline-flex h-7 items-center gap-1.5 rounded-pill pr-1.5 pl-2 font-medium text-ink-primary transition-colors hover:bg-surface-control disabled:cursor-not-allowed disabled:opacity-45 aria-expanded:bg-surface-control ${FOCUS_RING}`}
          >
            <LayoutIcon className="size-3.5 text-ink-secondary" />
            {LAYOUT_LABELS[value]}
            <ChevronDownIcon className="size-3.5 text-ink-secondary" />
          </button>
        )}
      >
        <LayoutChoices
          layouts={layouts}
          value={value}
          onChange={onChange}
          phone={phone}
        />
      </Popover>
    </div>
  );
}
