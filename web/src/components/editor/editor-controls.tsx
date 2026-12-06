"use client";

import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { CaptionOptionsControl } from "@/components/pickers/caption-options";
import {
  CaptionGlyph,
  CaptionSampleText,
  LayoutGlyph,
} from "@/components/pickers/style-samples";
import {
  CaptionStylePicker,
  LayoutThumbPicker,
} from "@/components/pickers/style-pickers";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  CaptionsIcon,
  ChevronDownIcon,
  CloseIcon,
  LayoutIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "@/components/ui/menu";
import { Switch } from "@/components/ui/switch";
import type {
  CaptionLine,
  CaptionOptions,
  CaptionStyle,
} from "@/lib/api/types";
import {
  CAPTION_STYLE_LABELS,
  LAYOUT_LABELS,
  type SetupLayout,
} from "@/lib/profiles";

/** Two corner brackets: the crop tool. */
export function CropIcon({ className = "size-4" }: { className?: string }) {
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
      <path d="M6.5 3v13.5a1 1 0 0 0 1 1H21" />
      <path d="M3 6.5h13.5a1 1 0 0 1 1 1V21" />
    </svg>
  );
}

const TOOLBAR_BUTTON = `inline-flex h-8 items-center gap-1.5 rounded-pill px-2.5 text-sm font-medium whitespace-nowrap text-ink-primary transition-colors hover:bg-surface-control disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent aria-expanded:bg-surface-control aria-pressed:bg-surface-elevated ${FOCUS_RING}`;

/** Why captions can't be turned on, behind an (i). */
export function CaptionsUnavailableTip() {
  return (
    <InfoTip label="Why captions are off">
      This server can&apos;t burn in captions. Install the captions extra (uv
      sync --extra captions) and restart it to turn them on.
    </InfoTip>
  );
}

/** "Layout: Split facecam ▾": a menu of the layouts the server renders, with a check mark. */
export function LayoutMenu({
  layouts,
  value,
  onChange,
  disabled,
}: {
  layouts: readonly SetupLayout[];
  value: SetupLayout;
  onChange: (layout: SetupLayout) => void;
  disabled: boolean;
}) {
  return (
    <Menu
      label="Layout"
      align="start"
      className="w-52"
      trigger={(props) => (
        <button
          type="button"
          {...props}
          disabled={disabled}
          aria-label={`Layout: ${LAYOUT_LABELS[value]}`}
          className={TOOLBAR_BUTTON}
        >
          <LayoutGlyph layout={value} className="size-4 text-ink-secondary" />
          <span className="text-ink-secondary max-sm:sr-only">Layout:</span>
          {LAYOUT_LABELS[value]}
          <ChevronDownIcon className="size-3.5 text-ink-secondary" />
        </button>
      )}
    >
      <MenuLabel>Layout</MenuLabel>
      {layouts.map((layout) => (
        <MenuItem
          key={layout}
          icon={<LayoutGlyph layout={layout} />}
          checked={layout === value}
          onSelect={() => onChange(layout)}
        >
          {LAYOUT_LABELS[layout]}
        </MenuItem>
      ))}
    </Menu>
  );
}

/** The crop toggle: shows the whole source frame with its boxes. */
export function CropToggle({
  pressed,
  onPressedChange,
  disabled,
}: {
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
  disabled: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={() => onPressedChange(!pressed)}
      className={TOOLBAR_BUTTON}
    >
      <CropIcon className="size-4 text-ink-secondary" />
      Crop
    </button>
  );
}

/**
 * "Captions: Bold ▾": Off or one of the styles the server renders. Disabled, with an (i)
 * saying why, when the server can't burn in captions.
 */
export function CaptionsMenu({
  styles,
  captions,
  style,
  onChange,
  available,
  checking,
}: {
  styles: readonly CaptionStyle[];
  captions: boolean;
  style: CaptionStyle;
  onChange: (captions: boolean, style: CaptionStyle) => void;
  available: boolean;
  /** Still asking the server whether it can caption. */
  checking: boolean;
}) {
  const current = captions && available ? CAPTION_STYLE_LABELS[style] : "Off";
  return (
    <span className="inline-flex items-center gap-0.5">
      <Menu
        label="Captions"
        align="start"
        className="w-44"
        trigger={(props) => (
          <button
            type="button"
            {...props}
            disabled={!available || checking}
            aria-label={`Captions: ${current}`}
            className={TOOLBAR_BUTTON}
          >
            <CaptionsIcon className="size-4 text-ink-secondary" />
            <span className="text-ink-secondary max-sm:sr-only">Captions:</span>
            {current}
            <ChevronDownIcon className="size-3.5 text-ink-secondary" />
          </button>
        )}
      >
        <MenuItem
          icon={<CaptionGlyph style={null} />}
          checked={!captions}
          onSelect={() => onChange(false, style)}
        >
          Off
        </MenuItem>
        <MenuSeparator />
        {styles.map((option) => (
          <MenuItem
            key={option}
            icon={<CaptionGlyph style={option} />}
            checked={captions && option === style}
            onSelect={() => onChange(true, option)}
          >
            {CAPTION_STYLE_LABELS[option]}
          </MenuItem>
        ))}
      </Menu>
      {!available && !checking && <CaptionsUnavailableTip />}
    </span>
  );
}

export type ToolPanelId = "layout" | "captions";

const TOOLS: readonly { id: ToolPanelId; label: string; icon: ReactNode }[] = [
  { id: "layout", label: "Layout", icon: <LayoutIcon className="size-5" /> },
  {
    id: "captions",
    label: "Captions",
    icon: <CaptionsIcon className="size-5" />,
  },
];

/**
 * The tool strip: a vertical column of tools on the right (a bar along the bottom on a phone),
 * each opening its panel. Escape on the open tool's button closes its panel. `buttonRef` hands
 * the editor each button, so closing a panel can return focus to the one that opened it.
 */
export function ToolStrip({
  active,
  panelId,
  onToggle,
  onClose,
  buttonRef,
}: {
  active: ToolPanelId | null;
  panelId: string;
  onToggle: (tool: ToolPanelId) => void;
  onClose: () => void;
  buttonRef?: (tool: ToolPanelId, button: HTMLButtonElement | null) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Editor tools"
      className="flex shrink-0 gap-1 max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-40 max-sm:h-14 max-sm:justify-around max-sm:border-t max-sm:border-border-subtle max-sm:bg-surface-sidebar max-sm:px-4 sm:order-3 sm:w-16 sm:flex-col sm:items-center sm:py-3"
    >
      {TOOLS.map((tool) => {
        const pressed = active === tool.id;
        return (
          <button
            key={tool.id}
            ref={(button) => buttonRef?.(tool.id, button)}
            type="button"
            data-tour={`editor-${tool.id}`}
            aria-pressed={pressed}
            aria-controls={pressed ? panelId : undefined}
            onClick={() => onToggle(tool.id)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !pressed || event.defaultPrevented)
                return;
              event.preventDefault();
              onClose();
            }}
            className={`flex w-14 flex-col items-center justify-center gap-1 rounded-control py-1.5 text-2xs font-medium transition-colors max-sm:h-12 max-sm:w-20 ${
              pressed
                ? "bg-surface-control text-ink-primary"
                : "text-ink-secondary hover:bg-surface-control hover:text-ink-primary"
            } ${FOCUS_RING}`}
          >
            {tool.icon}
            {tool.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * A tool's 260px panel beside the strip; on a phone, a sheet above the bottom bar. Escape or
 * the ✕ closes it. `takeFocus` (the phone's sheet, which covers the timeline) moves focus into
 * it when it opens, so the timeline's keys don't act on what's behind it.
 */
export function ToolPanel({
  id,
  title,
  takeFocus = false,
  onClose,
  children,
}: {
  id: string;
  title: string;
  takeFocus?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const headingId = useId();
  const ref = useRef<HTMLElement | null>(null);
  // On opening only (a new panel is a new element): later renders leave focus where it is.
  const focusOnOpen = useRef(takeFocus);
  useEffect(() => {
    if (focusOnOpen.current) ref.current?.focus({ preventScroll: true });
  }, []);
  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    // Keys from an overlay opened inside (an InfoTip, a portal) are its own business.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      onClose();
    }
  }
  return (
    <section
      ref={ref}
      id={id}
      tabIndex={-1}
      aria-labelledby={headingId}
      // Its keys are its own: the timeline's shortcuts stay out of an open panel (#272).
      data-owns-keys=""
      onKeyDown={handleKeyDown}
      className="flex w-[260px] shrink-0 flex-col gap-3 self-start overflow-y-auto rounded-card border border-border-subtle bg-surface-panel p-3 outline-none motion-safe:animate-pop-in max-sm:fixed max-sm:inset-x-0 max-sm:bottom-14 max-sm:z-40 max-sm:max-h-[60svh] max-sm:w-auto max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0 max-sm:p-4 sm:mt-3 sm:max-h-[calc(100%-1.5rem)]"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-label font-semibold">
          {title}
        </h2>
        <IconButton
          label={`Close ${title.toLowerCase()}`}
          size="sm"
          tooltip={false}
          onClick={onClose}
        >
          <CloseIcon />
        </IconButton>
      </div>
      {children}
    </section>
  );
}

/**
 * The Layout panel: the layouts' example pictures with the line under them saying what the
 * selected one does, and Reset framing once a box has moved.
 */
export function LayoutPanelContent({
  layouts,
  value,
  onChange,
  disabled,
  framingEdited,
  onResetFraming,
}: {
  layouts: readonly SetupLayout[];
  value: SetupLayout;
  onChange: (layout: SetupLayout) => void;
  disabled: boolean;
  framingEdited: boolean;
  onResetFraming: () => void;
}) {
  return (
    <>
      <LayoutThumbPicker
        layouts={layouts}
        layout="grid"
        columns={2}
        // The phone's bottom sheet is the screen's width: all four in one row.
        className="max-sm:grid-cols-4!"
        aspect="9/16"
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
      {framingEdited && (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={onResetFraming}
        >
          Reset framing
        </Button>
      )}
    </>
  );
}

/**
 * The Captions panel: the Show captions switch, a 2-column grid of style thumbnails and the
 * caption colours and placement.
 */
export function CaptionsPanelContent({
  styles,
  captions,
  style,
  onChange,
  captionOptions = null,
  onCaptionOptionsChange,
  optionsSupported = false,
  layout = null,
  optionsPreview = false,
  facecamShown = true,
  captionLines = null,
  phone = false,
  available,
  checking,
}: {
  styles: readonly CaptionStyle[];
  captions: boolean;
  style: CaptionStyle;
  onChange: (captions: boolean, style: CaptionStyle) => void;
  /** Caption colours and placement (§ 6.6a); the canvas shows them. */
  captionOptions?: CaptionOptions | null;
  onCaptionOptionsChange?: (next: CaptionOptions | null) => void;
  /** Whether the server renders them (`Health.caption_options`). */
  optionsSupported?: boolean;
  /** The clip's layout, for the notes on where captions land. */
  layout?: SetupLayout | null;
  /**
   * Give the caption options their own preview (on the layout's example picture): while the
   * canvas has no video to show them over.
   */
  optionsPreview?: boolean;
  /** Whether the clip shows a facecam, for the notes on captions landing over it. */
  facecamShown?: boolean;
  /** The clip's own caption lines, so the phone sheet's preview shows real words when available. */
  captionLines?: readonly CaptionLine[] | null;
  /** Narrow screen where the sheet covers the canvas's live caption: show a faithful preview beside the swatches. */
  phone?: boolean;
  available: boolean;
  checking: boolean;
}) {
  const labelId = useId();
  const usable = available && !checking;
  const previewWords =
    captionLines && captionLines.length > 0
      ? captionLines[0].text.trim().split(/\s+/).slice(0, 5)
      : undefined;
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1 text-sm text-ink-primary">
          <span id={labelId}>Show captions</span>
          {!available && !checking && <CaptionsUnavailableTip />}
        </span>
        <Switch
          aria-labelledby={labelId}
          checked={captions && usable}
          disabled={!usable}
          onCheckedChange={(checked) => onChange(checked, style)}
        />
      </div>
      {/* Faded while captions are off, like the colours below; picking a style turns them on. */}
      <div
        data-testid="caption-styles"
        className={`transition-opacity duration-150 ${
          captions && usable ? "" : "opacity-50 hover:opacity-80"
        }`}
      >
        <CaptionStylePicker
          styles={styles}
          layout="grid"
          columns={2}
          aspect="16/9"
          value={style}
          captionOptions={captionOptions}
          disabled={!usable}
          onChange={(next) => onChange(true, next)}
        />
      </div>
      {onCaptionOptionsChange && (
        <>
          {/* On a phone the bottom sheet covers the bottom of the 9:16 canvas where the live
              caption sits, so pin a faithful live caption preview right above the colour swatches. */}
          {phone && captions && usable && (
            <div
              data-testid="mobile-caption-preview"
              aria-hidden="true"
              className="sticky top-0 z-10 -mx-1 flex min-h-14 items-center justify-center rounded-control border border-border-subtle bg-scrim-strong px-3 py-2 text-center text-base leading-tight backdrop-blur-sm"
            >
              <CaptionSampleText
                style={style}
                options={captionOptions}
                words={previewWords}
              />
            </div>
          )}
          {/* The canvas beside it shows the colours and the placement over the video; without a
              video the control shows its own preview. */}
          <CaptionOptionsControl
            style={style}
            value={captionOptions}
            onChange={onCaptionOptionsChange}
            layout={layout}
            preview={optionsPreview}
            facecam={facecamShown}
            disabled={!usable || !captions}
            unsupported={!optionsSupported}
            className="border-t border-border-subtle pt-3"
          />
        </>
      )}
    </>
  );
}
