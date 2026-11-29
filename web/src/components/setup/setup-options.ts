// The setup page's state and the pure rules around it: a draft of the job options, built from a
// profile, edited on the page, and turned into a `POST /jobs` request (contract § 3.1).

import type {
  CaptionStyle,
  ClipLength,
  CreateJobRequest,
  JobOptions,
  Profile,
} from "@/lib/api/types";
import { MIN_RANGE_S } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import {
  CAPTION_STYLE_LABELS,
  LAYOUT_LABELS,
  clipLengthName,
  supportedCaptionStyle,
  supportedLayout,
  type ServerCapabilities,
  type SetupLayout,
} from "@/lib/profiles";

export interface SetupDraft {
  /** Analyzed part of the VOD, whole seconds from its start. */
  rangeStartS: number;
  rangeEndS: number;
  clips: boolean;
  highlights: boolean;
  clipLength: ClipLength;
  layout: SetupLayout;
  captions: boolean;
  captionStyle: CaptionStyle;
}

/** How many clips the automatic exports render (§ 6.1a). */
export const AUTO_CLIP_COUNT = 10;

/** The options of `profile` that this server can honour, over the whole VOD. */
export function draftFromProfile(
  profile: Profile,
  capabilities: ServerCapabilities,
  durationS: number,
): SetupDraft {
  return {
    rangeStartS: 0,
    rangeEndS: wholeDuration(durationS),
    ...profileOutputs(profile, capabilities),
  };
}

/** Switch to `profile`: its outputs, layout, captions and clip length; the range stays. */
export function applyProfile(
  draft: SetupDraft,
  profile: Profile,
  capabilities: ServerCapabilities,
): SetupDraft {
  return { ...draft, ...profileOutputs(profile, capabilities) };
}

function profileOutputs(
  profile: Profile,
  capabilities: ServerCapabilities,
): Omit<SetupDraft, "rangeStartS" | "rangeEndS"> {
  return {
    clips: profile.outputs.clips,
    highlights: profile.outputs.highlights,
    clipLength: profile.clip_length,
    layout: supportedLayout(profile.layout, capabilities),
    // `null` and `true` both mean "on when the server can caption" (§ 9.10).
    captions: capabilities.captionsAvailable && profile.captions !== false,
    captionStyle: supportedCaptionStyle(profile.caption_style, capabilities),
  };
}

/** Whether the draft's outputs still match `profile` (else the summary marks it edited). */
export function matchesProfile(
  draft: SetupDraft,
  profile: Profile,
  capabilities: ServerCapabilities,
): boolean {
  const own = profileOutputs(profile, capabilities);
  return (
    draft.clips === own.clips &&
    draft.highlights === own.highlights &&
    draft.clipLength === own.clipLength &&
    draft.layout === own.layout &&
    draft.captions === own.captions &&
    draft.captionStyle === own.captionStyle
  );
}

// --- Range ----------------------------------------------------------------------------------

function wholeDuration(durationS: number): number {
  return Number.isFinite(durationS) && durationS > 0
    ? Math.round(durationS)
    : 0;
}

/** Whether the VOD is long enough to pick a part of it (at least `MIN_RANGE_S`). */
export function rangeEditable(durationS: number): boolean {
  return wholeDuration(durationS) > MIN_RANGE_S;
}

/** Move the start, keeping at least `MIN_RANGE_S` before the end. */
export function withRangeStart(
  draft: SetupDraft,
  startS: number,
  durationS: number,
): SetupDraft {
  if (!rangeEditable(durationS)) return draft;
  const start = clampRound(startS, 0, draft.rangeEndS - MIN_RANGE_S);
  return { ...draft, rangeStartS: start };
}

/** Move the end, keeping at least `MIN_RANGE_S` after the start. */
export function withRangeEnd(
  draft: SetupDraft,
  endS: number,
  durationS: number,
): SetupDraft {
  if (!rangeEditable(durationS)) return draft;
  const end = clampRound(
    endS,
    draft.rangeStartS + MIN_RANGE_S,
    wholeDuration(durationS),
  );
  return { ...draft, rangeEndS: end };
}

/** Slide the whole range so it starts at `startS`, keeping its length inside the VOD. */
export function withRangeMoved(
  draft: SetupDraft,
  startS: number,
  durationS: number,
): SetupDraft {
  const length = draft.rangeEndS - draft.rangeStartS;
  const start = clampRound(startS, 0, wholeDuration(durationS) - length);
  return { ...draft, rangeStartS: start, rangeEndS: start + length };
}

function clampRound(value: number, low: number, high: number): number {
  const rounded = Math.round(Number.isFinite(value) ? value : low);
  return Math.min(Math.max(rounded, low), Math.max(low, high));
}

/** Keyboard steps for the range handles: small (arrows) and large (Page Up/Down, Shift). */
export function rangeSteps(durationS: number): {
  small: number;
  large: number;
} {
  return durationS <= 3600
    ? { small: 5, large: 60 }
    : { small: 60, large: 600 };
}

/** `h:mm:ss`, as the range fields show it. */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Seconds from what the user typed in a range field: `h:mm:ss`, `m:ss`, plain seconds, or
 * `1h2m3s`. Null when it isn't a time.
 */
export function parseClock(text: string): number | null {
  const value = text.trim().toLowerCase();
  if (value === "") return null;
  if (/^\d+(?::\d{1,2}){0,2}$/.test(value)) {
    const parts = value.split(":").map(Number);
    if (parts.slice(1).some((part) => part >= 60)) return null;
    return parts.reduce((total, part) => total * 60 + part, 0);
  }
  const units = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/.exec(value);
  if (units && (units[1] || units[2] || units[3])) {
    const [h, m, s] = [units[1], units[2], units[3]].map((part) =>
      part ? Number(part) : 0,
    );
    return h * 3600 + m * 60 + s;
  }
  return null;
}

/** A length in words: "2h 28m", "6m", "1m 30s", "45s". */
export function formatSpan(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

// --- Request --------------------------------------------------------------------------------

/** The job options of a draft: `JobOptions` with the layout and style this page offers. */
export type DraftOptions = Omit<JobOptions, "layout" | "caption_style"> & {
  layout: SetupLayout;
  caption_style: CaptionStyle;
};

/** The job options the draft asks for, normalized like the server echoes them (§ 3.2). */
export function draftOptions(
  draft: SetupDraft,
  durationS: number,
): DraftOptions {
  const duration = wholeDuration(durationS);
  return {
    range_start_s: draft.rangeStartS > 0 ? draft.rangeStartS : null,
    // "To the end" is null, so equal analyses are reused (§ 3.1).
    range_end_s:
      draft.rangeEndS > 0 && draft.rangeEndS < duration
        ? draft.rangeEndS
        : null,
    clip_length: draft.clipLength,
    outputs: { clips: draft.clips, highlights: draft.highlights },
    layout: draft.layout,
    caption_style: draft.captionStyle,
    captions: draft.captions,
  };
}

export type VideoSource =
  | { kind: "none" }
  | { kind: "upload"; uploadId: string }
  | { kind: "path"; path: string };

/** The `POST /jobs` body for the draft. */
export function jobRequest({
  videoId,
  draft,
  durationS,
  source,
}: {
  videoId: string;
  draft: SetupDraft;
  durationS: number;
  source: VideoSource;
}): CreateJobRequest {
  return {
    vod: videoId,
    video_path: source.kind === "path" ? source.path : null,
    upload_id: source.kind === "upload" ? source.uploadId : null,
    ...draftOptions(draft, durationS),
  };
}

// --- Summary --------------------------------------------------------------------------------

export interface SummaryItem {
  label: string;
  value: string;
}

/** The summary's line items (Range, Length, Clips, Layout, Captions, Highlights). */
export function summaryItems(draft: SetupDraft): SummaryItem[] {
  const items: SummaryItem[] = [
    {
      label: "Range",
      value: `${formatTime(draft.rangeStartS)}–${formatTime(draft.rangeEndS)}`,
    },
    { label: "Length", value: formatSpan(draft.rangeEndS - draft.rangeStartS) },
    {
      label: "Clips",
      value: draft.clips
        ? `Top ${AUTO_CLIP_COUNT} · ${clipLengthName(draft.clipLength)}`
        : "Off",
    },
  ];
  if (draft.clips) {
    items.push({ label: "Layout", value: LAYOUT_LABELS[draft.layout] });
  }
  items.push(
    {
      label: "Captions",
      value: draft.captions ? CAPTION_STYLE_LABELS[draft.captionStyle] : "Off",
    },
    { label: "Highlights", value: draft.highlights ? "On" : "Off" },
  );
  return items;
}

/** Whether the draft asks for anything at all. */
export function hasOutput(draft: SetupDraft): boolean {
  return draft.clips || draft.highlights;
}
