// The setup page's state and the pure rules around it: a draft of the job options, built from a
// profile, edited on the page, and turned into a `POST /jobs` request (contract § 3.1).

import type {
  CaptionOptions,
  CaptionStyle,
  ClipLength,
  CreateJobRequest,
  JobOptions,
  Profile,
} from "@/lib/api/types";
import { CLIP_LENGTHS_S, MIN_RANGE_S } from "@/lib/api/types";
import { normalizedCaptionOptions } from "@/lib/automatic-outputs";
import {
  autoClipCount,
  clampClipCount,
  resolveClipCount,
} from "@/lib/clip-count";
import {
  CAPTION_STYLE_LABELS,
  LAYOUT_LABELS,
  supportedCaptionStyle,
  supportedLayout,
  type ServerCapabilities,
  type SetupLayout,
} from "@/lib/profiles";

import {
  outputTone,
  TONE_OUTPUTS,
  type OutputTone,
} from "@/components/start/output-tone";

export interface SetupDraft {
  /** Analyzed part of the VOD, whole seconds from its start. */
  rangeStartS: number;
  rangeEndS: number;
  clips: boolean;
  highlights: boolean;
  clipLength: ClipLength;
  /**
   * Chosen clip count (1-20), or null once Auto is picked; undefined until the person picks
   * either, which is automatic too but leaves an earlier analysis's count as it is.
   */
  clipCount: number | null | undefined;
  layout: SetupLayout;
  captions: boolean;
  captionStyle: CaptionStyle;
  /** Caption colours and placement (§ 6.6a), normalized; null is the style's own look. */
  captionOptions: CaptionOptions | null;
}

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

function profileOutputs(
  profile: Profile,
  capabilities: ServerCapabilities,
): Omit<SetupDraft, "rangeStartS" | "rangeEndS"> {
  return {
    clips: profile.outputs.clips,
    highlights: profile.outputs.highlights,
    clipLength: profile.clip_length,
    // Profiles don't store a clip count: every analysis starts at the automatic count.
    clipCount: undefined,
    layout: supportedLayout(profile.layout, capabilities),
    // `null` and `true` both mean "on when the server can caption" (§ 9.10).
    captions: capabilities.captionsAvailable && profile.captions !== false,
    captionStyle: supportedCaptionStyle(profile.caption_style, capabilities),
    // Only for a server that renders them (`Health.caption_options`): an older one would
    // keep a look it can't make, or refuse the field.
    captionOptions: capabilities.captionOptions
      ? normalizedCaptionOptions(profile.caption_options)
      : null,
  };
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
 * `1h2m3s`. A dot or a space works as the separator too ("1.30.00", "1 30 00"), for a phone
 * keyboard that leans numeric. Null when it isn't a time.
 */
export function parseClock(text: string): number | null {
  const value = text.trim().toLowerCase();
  if (value === "") return null;
  if (/^\d+(?:(?::|\.|\s+)\d{1,2}){0,2}$/.test(value)) {
    const parts = value.split(/[:.]|\s+/).map(Number);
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

/** The length of the analyzed span in seconds (the chosen range, clamped to the VOD). */
export function analyzedRangeS(draft: SetupDraft, durationS: number): number {
  if (!Number.isFinite(durationS) || durationS <= 0) return 0;
  // The whole VOD is sent as an open range and ranked at its exact length, without the
  // whole-second rounding the range handles use; the Auto preview must match the backend.
  if (isWholeRange(draft, durationS)) return durationS;
  const duration = wholeDuration(durationS);
  const start = Math.min(Math.max(draft.rangeStartS, 0), duration);
  const end = Math.min(Math.max(draft.rangeEndS, start), duration);
  return end - start;
}

/** The automatic clip count the draft's range currently resolves to. */
export function autoClipCountFor(draft: SetupDraft, durationS: number): number {
  const analyzedS = analyzedRangeS(draft, durationS);
  return analyzedS > 0 ? autoClipCount(analyzedS) : autoClipCount(durationS);
}

/** Set an explicit clip count (clamped to 1-20) or null to return to automatic. */
export function withClipCount(
  draft: SetupDraft,
  clipCount: number | null,
): SetupDraft {
  return {
    ...draft,
    clipCount: clipCount === null ? null : clampClipCount(clipCount),
  };
}

/** Step from the currently resolved count (automatic or chosen) to a chosen one. */
export function withClipCountStep(
  draft: SetupDraft,
  delta: number,
  durationS: number,
): SetupDraft {
  const current = resolveClipCount(
    draft.clipCount,
    analyzedRangeS(draft, durationS) || wholeDuration(durationS),
  );
  return withClipCount(draft, current + delta);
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
  const captionOptions = normalizedCaptionOptions(draft.captionOptions);
  return {
    range_start_s: draft.rangeStartS > 0 ? draft.rangeStartS : null,
    // "To the end" is null, so equal analyses are reused (§ 3.1).
    range_end_s:
      draft.rangeEndS > 0 && draft.rangeEndS < duration
        ? draft.rangeEndS
        : null,
    clip_length: draft.clipLength,
    // Only when picked (null is Auto), so the same link again keeps the count its analysis has.
    // Omitted for highlights alone: the page hides it then, but it would still limit the
    // video's moments.
    ...(draft.clips && draft.clipCount !== undefined
      ? { clip_count: draft.clipCount }
      : {}),
    outputs: { clips: draft.clips, highlights: draft.highlights },
    layout: draft.layout,
    caption_style: draft.captionStyle,
    // Only when set, as the automatic renders ask (§ 6.6a): a server from before caption
    // options refuses the field, and leaving it out is the style's own look anyway. Sent with
    // captions on or off, like the style; they count only while captions are on.
    ...(captionOptions ? { caption_options: captionOptions } : {}),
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

// --- Customise ----------------------------------------------------------------------------

/** What the draft makes, as one of the output choice's three options. */
export function draftTone(draft: SetupDraft): OutputTone {
  return outputTone({ clips: draft.clips, highlights: draft.highlights });
}

/** Make what `tone` stands for (the output choice always asks for something). */
export function withTone(draft: SetupDraft, tone: OutputTone): SetupDraft {
  return { ...draft, ...TONE_OUTPUTS[tone] };
}

/**
 * The folded Customise section in a few words, only the parts that apply to what the draft makes:
 * the clip count and length, then the look ("10 clips, 20–45s, Split facecam, Classic captions").
 */
export function customiseSummary(
  draft: SetupDraft,
  durationS?: number,
): string {
  const parts: string[] = [];
  if (draft.clips) {
    const known =
      durationS !== undefined && Number.isFinite(durationS) && durationS > 0;
    const count =
      draft.clipCount ?? (known ? autoClipCountFor(draft, durationS) : null);
    const [low, high] = CLIP_LENGTHS_S[draft.clipLength];
    parts.push(
      count === null ? "Auto clips" : count === 1 ? "1 clip" : `${count} clips`,
      `${low}–${high}s`,
      LAYOUT_LABELS[draft.layout],
    );
  }
  parts.push(
    draft.captions
      ? `${CAPTION_STYLE_LABELS[draft.captionStyle]} captions`
      : "No captions",
  );
  return parts.join(", ");
}

/** Whether the draft asks for anything at all. */
export function hasOutput(draft: SetupDraft): boolean {
  return draft.clips || draft.highlights;
}

// --- Range readout ---------------------------------------------------------------------------

/** Whether the range is the whole VOD. */
type RangeOf = Pick<SetupDraft, "rangeStartS" | "rangeEndS">;

export function isWholeRange(draft: RangeOf, durationS: number): boolean {
  return draft.rangeStartS <= 0 && draft.rangeEndS >= wholeDuration(durationS);
}

/** The range under the strip: "Whole stream", or "0:12:00 – 1:45:00" and its length. */
export function rangeReadout(
  draft: RangeOf,
  durationS: number,
  youtube = false,
): { span: string; length: string | null } {
  if (isWholeRange(draft, durationS))
    return { span: youtube ? "Whole video" : "Whole stream", length: null };
  return {
    span: `${formatClock(draft.rangeStartS)} – ${formatClock(draft.rangeEndS)}`,
    length: formatSpan(draft.rangeEndS - draft.rangeStartS),
  };
}

// --- Thumbnail -------------------------------------------------------------------------------

/**
 * A larger copy of a Twitch thumbnail for the setup page's big cover: Twitch serves its CDN
 * thumbnails at any size named in the file name, and the lookup's is 320×180 (§ 3.10). Other
 * URLs come back as they are.
 */
export function largeThumbnailUrl(url: string | null): string | null {
  if (!url) return null;
  return /^https:\/\/[^/]*jtvnw\.net\//.test(url)
    ? url.replace(/-320x180(\.\w+)(\?|$)/, "-1280x720$1$2")
    : url;
}
