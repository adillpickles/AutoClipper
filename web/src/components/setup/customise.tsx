"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { CaptionOptionsControl } from "@/components/pickers/caption-options";
import {
  CaptionStylePicker,
  LayoutThumbPicker,
} from "@/components/pickers/style-pickers";
import { outputsIcon } from "@/components/start/preset-row";
import {
  OUTPUT_TONES,
  TONE_LABELS,
  TONE_OUTPUTS,
} from "@/components/start/output-tone";
import { ToneSelector } from "@/components/start/tone-selector";
import { FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { ChevronDownIcon } from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { Switch } from "@/components/ui/switch";
import type { ClipLength } from "@/lib/api/types";
import { CLIP_LENGTHS_S } from "@/lib/api/types";
import {
  CLIP_LENGTH_ORDER,
  clipLengthName,
  type ServerCapabilities,
} from "@/lib/profiles";

import { ClipCountControl } from "./clip-count-control";
import {
  autoClipCountFor,
  customiseSummary,
  draftTone,
  withClipCount,
  withClipCountStep,
  withTone,
  type SetupDraft,
} from "./setup-options";

/** One setting: its name, and the control under it. */
function Row({
  label,
  labelId,
  info,
  children,
}: {
  label: string;
  labelId?: string;
  info?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-1">
        <span id={labelId} className="text-sm text-ink-secondary">
          {label}
        </span>
        {info}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/**
 * The job's options for this VOD, folded away under one quiet line that sums them up: what to
 * make, the clip length, the layout and the captions. They start from the profile the start page
 * picked (the defaults from Settings), so most analyses never open it.
 */
export function Customise({
  draft,
  durationS,
  capabilities,
  onChange,
}: {
  draft: SetupDraft;
  durationS: number;
  capabilities: ServerCapabilities;
  onChange: (next: SetupDraft) => void;
}) {
  const [open, setOpen] = useState(false);
  // Opened low on the screen (a phone, under the sticky Find moments bar), the options would
  // start out of sight: bring the heading up so the first ones show.
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const opened = useRef(false);
  useEffect(() => {
    const toggle = toggleRef.current;
    if (!open || !opened.current || !toggle) return;
    opened.current = false;
    if (typeof toggle.scrollIntoView !== "function") return;
    if (toggle.getBoundingClientRect().top < window.innerHeight * 0.45) return;
    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    toggle.scrollIntoView({
      block: "start",
      behavior: reduced ? "auto" : "smooth",
    });
  }, [open]);
  // The clip lengths scroll sideways on a narrow phone, fading at the edge that has more.
  const [lengthsRef, lengthsFade] = useEdgeFade<HTMLDivElement>();
  const regionId = useId();
  const captionsLabelId = useId();
  const set = (next: Partial<SetupDraft>) => onChange({ ...draft, ...next });

  return (
    <div className="flex flex-col">
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => {
          opened.current = !open;
          setOpen((value) => !value);
        }}
        className={`group -mx-2 flex min-w-0 scroll-mt-16 items-center gap-3 rounded-card px-2 py-2 text-left transition-colors hover:bg-surface-panel ${FOCUS_RING}`}
      >
        <span className="text-label font-medium text-ink-primary">
          Customise
        </span>
        <span
          data-testid="customise-summary"
          // Two lines on a phone, so the length at its end isn't cut off.
          className="min-w-0 flex-1 truncate text-sm text-ink-tertiary max-sm:line-clamp-2 max-sm:whitespace-normal"
        >
          {customiseSummary(draft, durationS)}
        </span>
        <ChevronDownIcon
          className={`size-4 text-ink-secondary transition-transform duration-200 ease-out ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>
      <div
        id={regionId}
        role="region"
        aria-label="Customise"
        hidden={!open}
        className="flex flex-col gap-5 pt-3 pb-1 motion-safe:animate-rise-in"
      >
        <Row label="Make">
          <ToneSelector
            label="Make"
            size="md"
            hideIconsOnPhone
            options={OUTPUT_TONES.map((tone) => ({
              value: tone,
              label: TONE_LABELS[tone],
              icon: outputsIcon(TONE_OUTPUTS[tone]),
              tone,
            }))}
            value={draftTone(draft)}
            onChange={(tone) => onChange(withTone(draft, tone))}
            className="w-fit"
          />
        </Row>
        {draft.clips && (
          <>
            <Row label="Clip length">
              <div
                ref={lengthsRef}
                style={lengthsFade}
                data-testid="clip-length-row"
                className="max-w-full [scrollbar-width:none] overflow-x-auto [&::-webkit-scrollbar]:hidden"
              >
                <SegmentedToggle<ClipLength>
                  label="Clip length"
                  options={CLIP_LENGTH_ORDER.map((length) => {
                    const [low, high] = CLIP_LENGTHS_S[length];
                    return {
                      value: length,
                      label:
                        length === "auto"
                          ? `${clipLengthName(length)} ${low}–${high}s`
                          : `${low}–${high}s`,
                    };
                  })}
                  value={draft.clipLength}
                  onChange={(clipLength) => set({ clipLength })}
                  className="w-max"
                />
              </div>
            </Row>
            <Row
              label="Number of clips"
              info={
                <InfoTip label="About the number of clips">
                  Auto gives longer videos more clips, from 5 to 20.
                </InfoTip>
              }
            >
              <ClipCountControl
                value={draft.clipCount ?? null}
                autoValue={autoClipCountFor(draft, durationS)}
                onSelect={(clipCount) =>
                  onChange(withClipCount(draft, clipCount))
                }
                onStep={(delta) =>
                  onChange(withClipCountStep(draft, delta, durationS))
                }
              />
            </Row>
            <Row label="Layout">
              <LayoutThumbPicker
                layouts={capabilities.layouts}
                value={draft.layout}
                onChange={(layout) => set({ layout })}
                // Wide enough for the longest name with its check on one line.
                thumbClassName="w-[6.5rem]"
                pictureClassName="w-16"
              />
            </Row>
          </>
        )}
        <Row
          label="Captions"
          labelId={captionsLabelId}
          info={
            !capabilities.captionsAvailable && (
              <InfoTip label="Why captions are off">
                This server can&apos;t burn in captions. Install the captions
                extra (uv sync --extra captions) and restart it to turn them on.
              </InfoTip>
            )
          }
        >
          <div className="flex flex-col gap-3">
            <div className="flex h-6 items-center">
              <Switch
                checked={draft.captions}
                disabled={!capabilities.captionsAvailable}
                onCheckedChange={(captions) => set({ captions })}
                aria-labelledby={captionsLabelId}
              />
            </div>
            {draft.captions && (
              <>
                <CaptionStylePicker
                  styles={capabilities.captionStyles}
                  value={draft.captionStyle}
                  captionOptions={draft.captionOptions}
                  onChange={(captionStyle) => set({ captionStyle })}
                />
                {/* Colours and placement for this VOD, starting from the profile's. */}
                <CaptionOptionsControl
                  style={draft.captionStyle}
                  value={draft.captionOptions}
                  onChange={(captionOptions) => set({ captionOptions })}
                  layout={draft.clips ? draft.layout : null}
                  unsupported={!capabilities.captionOptions}
                  className="max-w-[40rem]"
                />
              </>
            )}
          </div>
        </Row>
      </div>
    </div>
  );
}
