// A finished job's automatic outputs (§ 6.1a of the API contract, #268): the server renders
// its top clips, and a highlights video when the job asked for one, with the job's own layout,
// captions, caption style and caption options. The results page asks for exactly these
// renders, so the server returns them (`200`) instead of rendering them again, and the
// in-browser mock queues the same ones when a job finishes. Both build their requests here.

import {
  CAPTION_STYLES,
  LEGACY_BOTTOM_PLACEMENT,
  type CaptionOptions,
  type CaptionPlacement,
  type CaptionStyle,
  type Candidate,
  type CreateExportRequest,
  type CreateHighlightsRequest,
  type ExportAvailability,
  type HighlightsSegment,
  type HighlightsVideo,
  type JobOptions,
  type Layout,
} from "@/lib/api/types";

/** The look of a job's automatic clips and highlights video. */
export interface AutomaticLook {
  captions: boolean;
  /** Only with captions on; null is classic, the server's default. */
  caption_style: CaptionStyle | null;
  /**
   * The job's caption options (§ 6.6a, #302), only with captions on; null is the style's own
   * look. Missing (a look built before #313) counts as null.
   */
  caption_options?: CaptionOptions | null;
}

/** The job options the automatic renders read (§ 3.2); missing on servers before 1.2. */
export type LookOptions = Pick<
  JobOptions,
  "layout" | "captions" | "caption_style" | "caption_options"
>;

/** What a job makes automatically, as the results page needs it. */
export interface AutomaticOutputs extends AutomaticLook {
  /** The job asked for a highlights video (`options.outputs.highlights`). */
  highlights: boolean;
}

const LAYOUTS: readonly Layout[] = [
  "center_crop",
  "configured_region",
  "stacked",
  "fit",
  "screenshare",
];

function isLayout(value: string | null | undefined): value is Layout {
  return (LAYOUTS as readonly (string | null | undefined)[]).includes(value);
}

function isCaptionStyle(
  value: string | null | undefined,
): value is CaptionStyle {
  return (CAPTION_STYLES as readonly (string | null | undefined)[]).includes(
    value,
  );
}

/**
 * The captions, caption style and caption options of a job's automatic renders: captions
 * unless the job turned them off, when the server can caption (`null` and `true` both mean "on
 * when available"); the job's style while captions are on and the server lists it, else none
 * (classic); the job's caption options while captions are on, as the server's automatic
 * renders take them (§ 6.1a). `captionStyles` is `Health.caption_styles`: missing (an older
 * server) means only classic, and null means `/health` didn't answer, so the job's style is
 * trusted.
 */
export function automaticLook(
  options: LookOptions | undefined,
  captionsAvailable: boolean,
  captionStyles: readonly string[] | null | undefined,
): AutomaticLook {
  const captions = options?.captions !== false && captionsAvailable;
  const wanted = options?.caption_style ?? null;
  const listed =
    captionStyles === null ||
    (captionStyles ?? ["classic"]).includes(wanted ?? "");
  return {
    captions,
    caption_style: captions && isCaptionStyle(wanted) && listed ? wanted : null,
    caption_options: captions
      ? normalizedCaptionOptions(options?.caption_options)
      : null,
  };
}

const CAPTION_OPTION_FIELDS = [
  "text_color",
  "stroke_color",
  "highlight_color",
  "placement",
  "placement_y",
] as const;

/**
 * Caption options as the server keeps them (§ 6.6a): colours upper-cased, every field present,
 * and null when nothing is set. A job's options come back normalized already; this also reads
 * an older client's partial object the same way, and a `bottom` placement (#353) as none.
 * `placement_y` is left out when unset, so options without it read as before.
 */
export function normalizedCaptionOptions(
  value: Partial<CaptionOptions> | null | undefined,
): CaptionOptions | null {
  if (!value) return null;
  const color = (raw: string | null | undefined) => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed === "" ? null : trimmed.toUpperCase();
  };
  const rawPlacement =
    typeof value.placement === "string"
      ? value.placement.trim()
      : (value.placement ?? null);
  const placement: CaptionPlacement | null =
    rawPlacement === LEGACY_BOTTOM_PLACEMENT ||
    rawPlacement === "" ||
    rawPlacement === null
      ? null
      : (rawPlacement as CaptionPlacement);
  const placementY =
    typeof value.placement_y === "number" &&
    Number.isFinite(value.placement_y) &&
    value.placement_y >= 0 &&
    value.placement_y <= 1
      ? value.placement_y
      : null;
  const options: CaptionOptions = {
    text_color: color(value.text_color),
    stroke_color: color(value.stroke_color),
    highlight_color: color(value.highlight_color),
    // `bottom`, from settings saved before #353, is the style's own height.
    placement,
  };
  if (placementY !== null) options.placement_y = placementY;
  return CAPTION_OPTION_FIELDS.every((key) => (options[key] ?? null) === null)
    ? null
    : options;
}

/** Whether two renders' caption options are the same look; missing and null are both none. */
export function sameCaptionOptions(
  a: Partial<CaptionOptions> | null | undefined,
  b: Partial<CaptionOptions> | null | undefined,
): boolean {
  const left = normalizedCaptionOptions(a);
  const right = normalizedCaptionOptions(b);
  if (left === null || right === null) return left === right;
  return CAPTION_OPTION_FIELDS.every(
    (key) => (left[key] ?? null) === (right[key] ?? null),
  );
}

/**
 * The caption fields of a render request with this look (§ 6.1a): the style and the options
 * only with captions on, each left out when it's the default, exactly as the server's own
 * automatic renders have them.
 */
export function captionFields(
  look: AutomaticLook,
  captions: boolean = look.captions,
): Pick<CreateExportRequest, "caption_style" | "caption_options"> {
  if (!captions) return {};
  return {
    ...(look.caption_style ? { caption_style: look.caption_style } : {}),
    ...(look.caption_options ? { caption_options: look.caption_options } : {}),
  };
}

/**
 * The layout of a job's automatic export of a candidate whose export offers `offered`: the
 * job's layout when it's offered, else `center_crop`, else `configured_region`; null when
 * neither is (the server makes no automatic clip then).
 */
export function automaticLayout(
  options: LookOptions | undefined,
  offered: readonly string[],
): Layout | null {
  const wanted = options?.layout ?? null;
  if (isLayout(wanted) && offered.includes(wanted)) return wanted;
  if (offered.includes("center_crop")) return "center_crop";
  if (offered.includes("configured_region")) return "configured_region";
  return null;
}

/**
 * The automatic export of `candidate` (§ 6.1a), or null when the server makes none: its
 * export isn't available, it's longer than the export maximum, or no layout is offered.
 */
export function automaticExportRequest(
  jobId: string,
  candidate: Candidate,
  availability: ExportAvailability,
  options: LookOptions | undefined,
  look: AutomaticLook,
): CreateExportRequest | null {
  if (availability.status !== "available") return null;
  const layout = automaticLayout(options, availability.layouts);
  if (layout === null) return null;
  if (!withinBounds(candidate, availability)) return null;
  return {
    job_id: jobId,
    candidate_id: candidate.candidate_id,
    start_s: candidate.start_s,
    end_s: candidate.end_s,
    layout,
    captions: look.captions,
    ...captionFields(look),
  };
}

/** The longest a highlights video may be (§ 7.1). */
const MAX_HIGHLIGHTS_S = 900;
/** The most moments a highlights video takes (§ 7.1). */
const MAX_HIGHLIGHTS_SEGMENTS = 20;

/**
 * The automatic highlights video of a job's top candidates (§ 6.1a), or null when none of
 * them can be exported: each moment with its own bounds, in stream order, with the job's
 * captions, caption style and caption options. Moments whose export isn't available, whose bounds aren't
 * exportable, or that would take it past 15 minutes are left out, lowest ranked first;
 * `availabilityOf` returns undefined for a moment whose availability isn't known.
 */
export function automaticHighlightsRequest(
  jobId: string,
  top: readonly Candidate[],
  availabilityOf: (candidate: Candidate) => ExportAvailability | undefined,
  look: AutomaticLook,
): CreateHighlightsRequest | null {
  const picked: Candidate[] = [];
  let total = 0;
  for (const candidate of top) {
    // Bounds not loaded yet (the results page skips the media call for a remembered clip)
    // count as exportable, as every moment of a job with media is.
    const availability = availabilityOf(candidate);
    if (availability && !withinBounds(candidate, availability)) continue;
    const duration = candidate.end_s - candidate.start_s;
    if (!(duration > 0) || !Number.isFinite(duration)) continue;
    if (
      total + duration > MAX_HIGHLIGHTS_S ||
      picked.length === MAX_HIGHLIGHTS_SEGMENTS
    ) {
      continue;
    }
    total += duration;
    picked.push(candidate);
  }
  if (picked.length === 0) return null;
  return {
    job_id: jobId,
    segments: streamOrder(picked),
    order: "chronological",
    captions: look.captions,
    ...captionFields(look),
  };
}

function withinBounds(
  candidate: Candidate,
  availability: ExportAvailability,
): boolean {
  if (availability.status !== "available") return false;
  const {
    min_start_s: min,
    max_end_s: max,
    max_duration_s: longest,
  } = availability;
  return (
    (min === null || min <= candidate.start_s) &&
    candidate.start_s < candidate.end_s &&
    (max === null || candidate.end_s <= max) &&
    (longest === null || candidate.end_s - candidate.start_s <= longest)
  );
}

/** Moments as a stream-order highlights video plays them: by start, end, then rank (§ 7.1). */
function streamOrder(candidates: readonly Candidate[]): HighlightsSegment[] {
  return [...candidates]
    .sort(
      (a, b) => a.start_s - b.start_s || a.end_s - b.end_s || a.rank - b.rank,
    )
    .map((candidate) => ({
      candidate_id: candidate.candidate_id,
      start_s: candidate.start_s,
      end_s: candidate.end_s,
    }));
}

/**
 * Whether `video` is the render `request` would get back (§ 7.1): the same moments in the
 * same order with the same trims, the same order and captions, and, with captions on, the same
 * style (null is classic) and caption options (§ 6.6a).
 */
export function isHighlightsFor(
  video: HighlightsVideo,
  request: CreateHighlightsRequest,
): boolean {
  const segments = request.segments ?? [];
  const captions = request.captions ?? false;
  const look = (style: string | null | undefined) => style ?? "classic";
  return (
    video.job_id === request.job_id &&
    video.order === (request.order ?? "chronological") &&
    video.captions === captions &&
    (!captions ||
      (look(video.caption_style) === look(request.caption_style) &&
        sameCaptionOptions(video.caption_options, request.caption_options))) &&
    video.segments.length === segments.length &&
    video.segments.every(
      (segment, i) =>
        segment.candidate_id === segments[i].candidate_id &&
        segment.start_s === segments[i].start_s &&
        segment.end_s === segments[i].end_s,
    )
  );
}
