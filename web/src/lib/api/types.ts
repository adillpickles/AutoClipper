// Types of the backend API, hand-written from docs/architecture/api-contract.md. Field names are
// the contract's snake_case. VOD positions are seconds (`*_s`), wall-clock times UTC ISO-8601
// strings (`*_at`), IDs strings. Every field is always present; optional values are `null`.

export type State = "queued" | "running" | "done" | "failed";
export interface ApiError {
  code: string; // open enum
  message: string;
  details: Record<string, unknown> | null;
}

export interface ErrorResponse {
  error: ApiError;
}

export interface Progress {
  stage: string; // open enum
  stage_index: number;
  stage_count: number;
  stage_fraction: number | null;
  message: string;
  /** Estimated 0-1 over the whole job or render (#259); null without an estimate. */
  overall_fraction?: number | null;
  /** Estimated seconds left (#259); null without an estimate. */
  eta_s?: number | null;
}

export interface AnalysisWarning {
  code: string; // open enum
  message: string;
  /**
   * Why an input is missing, when known (open enum, § 3.5): "download_failed" (a download was
   * tried and failed; re-analyzing may help) or "no_replay" (Twitch has no chat replay). Absent
   * on older servers and results, and for warnings without a known cause.
   */
  reason?: string | null;
}

export interface VideoUpload {
  upload_id: string;
  filename: string;
  size_bytes: number;
  duration_s: number | null;
}

export interface UploadProgress {
  loaded: number;
  total: number | null;
  fraction: number | null;
}

export interface UploadVideoOptions {
  onProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

/** Request layouts (§ 6.1); `ExportAvailability.layouts` says which a server renders. */
export type Layout =
  "center_crop" | "configured_region" | "stacked" | "fit" | "screenshare";

/** Caption looks (§ 6.6); `Health.caption_styles` says which a server renders. */
export type CaptionStyle = "classic" | "bold" | "karaoke" | "boxed" | "minimal";

/**
 * Layouts and caption styles in responses are open enums (§ 10): a newer server may send a
 * value this client doesn't know, so handle unknown strings with a default branch.
 */
export type OpenLayout = Layout | (string & {});
export type OpenCaptionStyle = CaptionStyle | (string & {});

/** Every caption style the contract defines, in display order (§ 6.6). */
export const CAPTION_STYLES: readonly CaptionStyle[] = [
  "classic",
  "bold",
  "karaoke",
  "boxed",
  "minimal",
];

/** Where burned-in captions sit (§ 6.6a); null keeps the caption style's own height. */
export type CaptionPlacement = "top" | "center";

/** Every caption placement, top to bottom (§ 6.6a). */
export const CAPTION_PLACEMENTS: readonly CaptionPlacement[] = [
  "top",
  "center",
];

/**
 * The placement offered before #353, where four of the five styles already sit. Settings saved
 * then may still have it; it reads as null, the style's own height (§ 6.6a).
 */
export const LEGACY_BOTTOM_PLACEMENT = "bottom";

/**
 * Changes to a caption style's look (§ 6.6a, #302). A null field keeps the style's own value.
 * Colours are `#RRGGBB` (any case in a request; the server echoes them upper-case, and a bad one
 * is `422 invalid_request` naming e.g. `caption_options.text_color`). An object whose fields are
 * all null is the same as `null`, and the server echoes it as `null`. `Health.caption_options`
 * says whether this server's renders apply them (both runners do, from #313).
 */
export interface CaptionOptions {
  text_color: string | null;
  stroke_color: string | null;
  /**
   * The lit word: `bold`'s word being spoken and `karaoke`'s words already spoken; `classic`,
   * `boxed` and `minimal` light the word being spoken in it when it's set. So it applies to
   * every style.
   */
  highlight_color: string | null;
  placement: CaptionPlacement | null;
  /**
   * The vertical centre of the caption block as a share of the frame's height from the top
   * (0–1); null (or absent, from an older server) keeps the style's own height. Used only when
   * `placement` is null. Set by dragging the caption in the highlights dialog's preview.
   */
  placement_y?: number | null;
}

/** What a request may send: any field left out is null. */
export type CaptionOptionsRequest = Partial<CaptionOptions>;

/** A colour the server accepts in `CaptionOptions` (§ 6.6a). */
export const CAPTION_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

/** Clip length presets (§ 3.1): auto 20-45 s, short 15-30, medium 30-60, long 60-90. */
export type ClipLength = "auto" | "short" | "medium" | "long";

/** Target clip duration range of each `clip_length`, in seconds (§ 3.1). */
export const CLIP_LENGTHS_S: Readonly<Record<ClipLength, [number, number]>> = {
  auto: [20, 45],
  short: [15, 30],
  medium: [30, 60],
  long: [60, 90],
};

/** The shortest analysis range a job may ask for (§ 3.1, `invalid_range`). */
export const MIN_RANGE_S = 60;

/** What a job produces when it finishes (§ 3.1). */
export interface JobOutputs {
  clips: boolean;
  highlights: boolean;
}

/**
 * A job's options as stored and echoed (§ 3.2); defaults are today's behaviour. On a reuse
 * (`200`), `outputs` gains the outputs the new request asked for; the rest are kept.
 */
export interface JobOptions {
  range_start_s: number | null;
  range_end_s: number | null;
  clip_length: ClipLength;
  /** The requested clip count (§ 3.1); null is automatic. Missing on older servers. */
  clip_count?: number | null;
  outputs: JobOutputs;
  layout: OpenLayout | null;
  caption_style: OpenCaptionStyle | null;
  captions: boolean | null;
  /** The automatic renders' caption colours and placement (#302); missing from older servers. */
  caption_options?: CaptionOptions | null;
}

export interface CreateJobRequest {
  vod: string;
  video_path?: string | null;
  upload_id?: string | null;
  /** Always start a new analysis instead of reusing one for the same input (§ 3.1, #187). */
  reanalyze?: boolean;
  /** Analyze only part of the VOD (#259); at least 60 s, else `422 invalid_range`. */
  range_start_s?: number | null;
  range_end_s?: number | null;
  clip_length?: ClipLength;
  /** The clip count (1-20), null for automatic; omitted keeps a reused job's own. */
  clip_count?: number | null;
  outputs?: Partial<JobOutputs>;
  /** What the automatic exports use (#259); null is the server's default. */
  layout?: Layout | null;
  caption_style?: CaptionStyle | null;
  captions?: boolean | null;
  /** Caption colours and placement for the automatic renders (#302); null is the style's. */
  caption_options?: CaptionOptionsRequest | null;
}

/**
 * How far a done job's own renders have got (§ 3.4, § 6.1a, #302): its automatic top clips and,
 * when it asked for one, its highlights video. The progress page's last step reads it:
 * `queuing` means the job just finished and the count isn't known yet; otherwise the step is
 * done when `done + failed === total` (nothing to render when `total` is 0). Renders the waiting
 * cap dropped aren't counted.
 */
export interface JobRenderProgress {
  total: number;
  done: number;
  failed: number;
  queuing: boolean;
}

/** Where a job's video comes from (§ 3.2): its `video_path`, an upload, or Twitch downloads. */
export type VideoSource = "file" | "upload" | "download";

export interface Job {
  job_id: string;
  video_id: string;
  video_path: string | null;
  state: State;
  progress: Progress | null;
  warnings: AnalysisWarning[];
  error: ApiError | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
  /** The options it was created with (#259); defaults on older servers' jobs. */
  options?: JobOptions;
  /** 1-based place in the analysis queue while queued (1 = starts next), else null. */
  queue_position?: number | null;
  /** Once done, its automatic renders' progress (#302); null before, and missing on older servers. */
  automatic_renders?: JobRenderProgress | null;
  /** Where its video comes from; missing on older servers. */
  video_source?: VideoSource;
}

export interface JobRenderSummary {
  render_id: string;
  kind: "export" | "highlights";
  candidate_id: string | null;
  state: State;
  file_available: boolean;
  download_url: string | null;
  duration_s: number | null;
  created_at: string;
  finished_at: string | null;
  /** Queued by the job itself when it finished (§ 6.1a, #302); missing on older servers. */
  automatic?: boolean;
}

export interface JobSummary {
  job_id: string;
  video_id: string;
  video_path: string | null;
  state: State;
  progress: Progress | null;
  title: string | null;
  broadcaster_id: string | null;
  broadcaster_display_name: string | null;
  duration_s: number | null;
  thumbnail_url: string | null;
  candidate_count: number | null;
  result_available: boolean;
  export_count: number;
  missing_export_count: number;
  highlights_count: number;
  missing_highlights_count: number;
  exports: JobRenderSummary[];
  highlights: JobRenderSummary[];
  warning_count: number;
  error: ApiError | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
  // #259; missing from older servers.
  options?: JobOptions;
  queue_position?: number | null;
  broadcaster_login?: string | null;
  profile_image_url?: string | null;
  /** As on `Job` (#302). */
  automatic_renders?: JobRenderProgress | null;
  /** As on `Job`; missing on older servers. */
  video_source?: VideoSource;
  /** On status lookups, the Library row's job ID if this analysis is hidden behind one. */
  library_row_job_id?: string | null;
}

export interface ListJobsParams {
  limit?: number;
  offset?: number;
  before?: string;
  q?: string;
  state?: State;
  /**
   * Only this channel's jobs (#283): a Twitch login or broadcaster ID, a YouTube channel's
   * `yt:<channel ID>`, or `none` for jobs without a known channel (§ 3.7).
   */
  channel?: string;
}

export interface JobCounts {
  running: number;
  queued: number;
}

export interface JobListResponse {
  items: JobSummary[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
  next_cursor: string | null;
}

export interface ListJobChannelsParams {
  q?: string;
  state?: State;
  /** How many of each channel's newest analyses to include, 0–20 (default 0). */
  jobs_per_channel?: number;
}

/** One channel of the Library (§ 3.7a, #283). */
export interface JobChannel {
  /** Stable identity: the broadcaster ID (else login), `yt:<ID>` on YouTube, or `none`. */
  key: string;
  /** The `channel` filter value that lists its analyses: the Twitch login when known. */
  channel: string;
  broadcaster_id: string | null;
  broadcaster_login: string | null;
  broadcaster_display_name: string | null;
  profile_image_url: string | null;
  vod_count: number;
  latest_created_at: string;
  /** Its newest `jobs_per_channel` analyses, newest first. */
  jobs: JobSummary[];
}

export interface JobChannelsResponse {
  items: JobChannel[];
  total: number;
}

export interface DeleteJobResponse {
  job_id: string;
  deleted: true;
  deleted_files: number;
  /**
   * Every job removed (#302): the job and the older analyses of its Library row (same VOD,
   * video source and options). Missing from older servers, which removed only `job_id`.
   */
  deleted_job_ids?: string[];
}

export interface VodSummary {
  video_id: string;
  title: string;
  broadcaster_id: string;
  broadcaster_display_name: string;
  duration_s: number;
  created_at: string;
}

export interface ScorerInfo {
  kind: "heuristic" | "trained_model" | "mock";
  name: string;
  run_id: string | null;
}

export type CandidateSource = "viewer_clips" | "discovered" | "both";

export interface SignalDetail {
  kind: string; // open enum
  label: string;
  detail: string;
}

/** Peak chat and audio z-scores inside a candidate (#259), for the results grades. */
export interface SignalStrength {
  chat_z: number | null;
  audio_z: number | null;
}

/** A letter grade for one signal family (§ 4.2, #303). */
export type Grade = "A" | "B" | "C" | "D";

/**
 * One signal family's grade (§ 4.2, #303). `grade: null` means the signal wasn't available
 * (no chat replay, muted audio, ...) and `note` says why; otherwise `note` is one plain line on
 * why it got that grade.
 */
export interface SignalGrade {
  grade: Grade | null;
  note: string;
}

/** The three families' grades; all three are always present when `grades` is. */
export interface CandidateGrades {
  chat: SignalGrade;
  audio: SignalGrade;
  viewer_clips: SignalGrade;
  /** YouTube's "Most replayed" curve (#376); only on YouTube results that had one. */
  most_replayed?: SignalGrade | null;
}

export interface Candidate {
  candidate_id: string;
  rank: number;
  score: number;
  start_s: number;
  end_s: number;
  source: CandidateSource;
  n_viewer_clips: number;
  top_signals: string[];
  title?: string | null;
  reason?: string | null;
  signal_details?: SignalDetail[];
  /** Omitted on results saved before #259. */
  signal_strength?: SignalStrength | null;
  /**
   * How strong the moment's signals were, an integer 0-100 on a fixed scale (#303): not
   * relative to the other moments of the result. Omitted on results saved before it.
   */
  display_score?: number;
  /** Per-signal letter grades with a plain note each (#303). Omitted on older results. */
  grades?: CandidateGrades;
  /**
   * The optional AI helper's one-line summary of the moment (#385). Omitted when the helper was
   * off, failed or gave none; the card shows `reason` then.
   */
  ai_summary?: string | null;
  /** The AI helper's score nudge (#385), already in `score`: at most ±0.05 of it. */
  ai_nudge?: number | null;
}

/** How the optional AI helper went for one analysis (#385, contract § 4.1). */
export interface AiHelperInfo {
  provider: string;
  model: string;
  state: "used" | "failed";
  n_requests: number;
  n_summaries: number;
  n_nudged: number;
  /** A plain reason when it failed (or part of it did); omitted otherwise. */
  message?: string | null;
}

/**
 * Chat and loudness over the stream for the timeline (#213, contract § 4.1). Point `i` covers
 * `[i * step_s, (i + 1) * step_s)`. `chat` is messages per second, `loudness` dBFS in [-60, 0].
 * A family that didn't arrive is `null`; a `null` entry is a stretch where nothing was measured.
 */
export interface Activity {
  step_s: number;
  chat: (number | null)[] | null;
  loudness: (number | null)[] | null;
}

/** The part of the VOD an analysis ranked (#265, contract § 4.1), `[start_s, end_s)`. */
export interface AnalysisRange {
  start_s: number;
  end_s: number;
}

/** Which ranked window produced a candidate's peak score (§ 4.1, #354). */
export interface CandidatePeak {
  candidate_id: string;
  window_index: number;
}

/** One merged Twitch viewer-clip moment across the VOD (§ 4.1, #354). */
export interface ViewerMoment {
  start_s: number;
  end_s: number;
  n_clips: number;
}

/**
 * Full-precision per-window rank scores and peak-selection trace inside the ranked span (§ 4.1, #354).
 * Window `i` covers `[start_s + i * stride_s, min(start_s + i * stride_s + window_s, vod.duration_s))`.
 * `smoothed` is the recorded centred rolling mean with partial edge windows (`min_samples=1`).
 */
export interface WindowScores {
  start_s: number;
  window_s: number;
  stride_s: number;
  scores: number[];
  smoothed: number[];
  smooth_windows: number;
  min_gap_s: number;
  rules_applied: boolean;
  peak_indices: number[];
  kept_peak_indices: number[];
  candidate_peaks: CandidatePeak[];
  // How each score was made (#354); omitted in results saved before them.
  /** The scorer's own scores, before the ranking rules and viewer clips, when either changed one. */
  base_scores?: number[] | null;
  /** The median of `base_scores` the rules measure heights from. */
  rules_median?: number | null;
  /** Windows the rules lowered: score = median + factor × (base − median). */
  rule_adjustments?: RuleAdjustment[] | null;
  /** What viewer clips added to each window's score, after the rules; omitted when nothing. */
  clip_points?: number[] | null;
  signals?: WindowSignals | null;
}

/** One window the ranking rules lowered (§ 4.1, #192, #354). */
export interface RuleAdjustment {
  window_index: number;
  flags: string[];
  factor: number;
}

/**
 * The chat and loudness each window was scored from (§ 4.1, #354): values, their z-scores
 * against the whole VOD (`null` where the scorer counted the signal as 0) and the VOD's mean
 * and spread. `loudness` is the loudest frame RMS on a 0–1 full-scale level.
 */
export interface WindowSignals {
  chat_rate?: (number | null)[] | null;
  chat_z?: (number | null)[] | null;
  chat_mean?: number | null;
  chat_std?: number | null;
  loudness?: (number | null)[] | null;
  loudness_z?: (number | null)[] | null;
  loudness_mean?: number | null;
  loudness_std?: number | null;
}

export interface AnalysisResult {
  schema_version: string;
  generated_at: string;
  vod: VodSummary;
  scorer: ScorerInfo;
  n_viewer_clips_total: number | null;
  /** The resolved number of clips the analysis shows and renders (1-20); missing on older results. */
  clip_count?: number;
  warnings: AnalysisWarning[];
  candidates: Candidate[];
  // Pipeline counts for the progress screen (#188); omitted when unknown.
  n_chat_messages?: number | null;
  n_windows?: number | null;
  // Timeline activity (#213); omitted when no chat or audio arrived, and in older results.
  activity?: Activity | null;
  // The ranked part of the VOD (#265); omitted for the whole VOD and in older results.
  // `activity` still covers the whole stream.
  analysis_range?: AnalysisRange | null;
  // Full-precision per-window rank scores and peak selection trace (#354); omitted when no
  // windows were scored (`no_signals`) and in older results.
  window_scores?: WindowScores | null;
  // Merged Twitch viewer-clip moments across the whole VOD (#354), independent of returned
  // candidates; omitted when viewer clips were unavailable or in older results.
  viewer_moments?: ViewerMoment[] | null;
  /**
   * True when `display_score` is the trained model's rating within the VOD (#47), which follows
   * the rank; omitted for the grade-based score (the chat_loudness fallback, older results).
   */
  display_score_is_model_rating?: boolean | null;
  /** Set when the optional AI helper ran (#385); omitted when it was off. */
  ai_helper?: AiHelperInfo | null;
}

export interface PreviewMedia {
  status: "available" | "preparing" | "unavailable";
  kind: string | null; // open enum: "video_file"
  url: string | null;
  media_start_s: number | null;
  media_end_s: number | null;
  reason: string | null;
  message: string | null;
}

export interface ExportAvailability {
  status: "available" | "unavailable";
  reason: string | null;
  message: string | null;
  min_start_s: number | null;
  max_end_s: number | null;
  max_duration_s: number | null;
  layouts: string[];
}

export interface CandidateMedia {
  job_id: string;
  candidate_id: string;
  video_id: string;
  preview: PreviewMedia;
  export: ExportAvailability;
}

/** A normalized source rectangle: fractions 0-1 of the frame (§ 6.1). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Smallest width or height of a crop rectangle, as a fraction of the frame (§ 6.1). */
export const MIN_RECT_SIZE = 0.05;

export interface CreateExportRequest {
  job_id: string;
  candidate_id: string;
  start_s: number;
  end_s: number;
  layout: Layout;
  captions: boolean;
  /** The main pane's source region (#259); null lets the layout decide. */
  crop?: Rect | null;
  /** The facecam's source region, `stacked` and `screenshare` only (#259). */
  facecam_crop?: Rect | null;
  /** Must be one of `Health.caption_styles` (#259); null is classic. */
  caption_style?: CaptionStyle | null;
  /** Caption colours and placement (#302); null is the style's own look. */
  caption_options?: CaptionOptionsRequest | null;
}

/**
 * One part of a clip framed part by part (§ 6.2, § 6.7, #313), in VOD seconds. `kind` is an open
 * enum: `facecam` (the facecam over the gameplay), `full_camera` (a crop on the streamer, whose
 * camera fills the frame) or `gameplay` (a crop on the action).
 */
export interface FramedPart {
  start_s: number;
  end_s: number;
  kind: "facecam" | "full_camera" | "gameplay" | (string & {});
  /**
   * What the render cuts out of the source frame for the gameplay pane, or for the whole picture
   * without a facecam pane. Null when the clip follows people (`Framing.crop_path`); older servers
   * omit all three.
   */
  crop?: Rect | null;
  /** The same for the facecam pane, and the pane's share of the height; only for `facecam`. */
  facecam_crop?: Rect | null;
  facecam_fraction?: number | null;
}

/** Where a clip's facecam came from when it's the remembered one (§ 6.2, #313). */
export type FacecamRemembered = "vod" | "channel";

export interface Export {
  export_id: string;
  job_id: string;
  candidate_id: string;
  video_id: string;
  start_s: number;
  end_s: number;
  layout: string;
  captions: boolean;
  state: State;
  progress: Progress | null;
  error: ApiError | null;
  download_url: string | null;
  filename?: string | null;
  /** Set when a finished `stacked` export fell back (#218): the layout it was rendered with. */
  effective_layout?: string | null;
  /** One sentence saying why the layout fell back (#218); null when it rendered as asked. */
  layout_note?: string | null;
  // Echoed from the request (#259).
  crop?: Rect | null;
  facecam_crop?: Rect | null;
  caption_style?: OpenCaptionStyle | null;
  /** As requested, normalized (#302); a reused render returns the options it was made with. */
  caption_options?: CaptionOptions | null;
  /**
   * What `layout_note` is about (§ 6.2, #313), open enum: `no_facecam`, `full_camera`,
   * `facecam_part` or `detection_failed`; null for other notes (a preset, an estimated box, a
   * job option that fell back). Older servers omit it.
   */
  layout_note_kind?: string | null;
  /** How a done `stacked` export was framed, part by part (#313); null when not framed so. */
  parts?: FramedPart[] | null;
  /** Whether its facecam is the one remembered for the VOD or the channel (#313). */
  facecam_remembered?: FacecamRemembered | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
}

export interface HighlightsSegment {
  candidate_id: string;
  start_s: number;
  end_s: number;
}

/**
 * How a highlights video's segments are ordered (§ 7.1): stream order, best first, or
 * `custom` — the order the `segments` are sent in.
 */
export type HighlightsOrder = "chronological" | "rank" | "custom";

export interface CreateHighlightsRequest {
  job_id: string;
  segments?: HighlightsSegment[] | null;
  /** Top candidates to include (1-20); omitted or null means the job's clip count (10 for older results). */
  count?: number | null;
  order?: HighlightsOrder;
  captions?: boolean;
  caption_style?: CaptionStyle | null;
  /** Caption colours and placement (#302); null is the style's own look. */
  caption_options?: CaptionOptionsRequest | null;
}

export interface HighlightsVideo {
  highlights_id: string;
  job_id: string;
  video_id: string;
  segments: HighlightsSegment[];
  order: HighlightsOrder;
  captions: boolean;
  state: State;
  progress: Progress | null;
  error: ApiError | null;
  download_url: string | null;
  filename?: string | null;
  duration_s: number | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
  caption_style?: OpenCaptionStyle | null;
  /** As requested, normalized (#302). */
  caption_options?: CaptionOptions | null;
}

// A job's ZIP download (§ 7.6): what it would contain right now.
export type ArchiveKind = "clips" | "highlights";

export interface ArchiveOmission {
  render_id: string;
  candidate_id: string | null;
  rank: number | null;
  reason: "queued" | "running" | "failed" | "file_missing";
}

export interface ArchiveStatus {
  kind: ArchiveKind;
  ready_count: number;
  omitted: ArchiveOmission[];
  filename: string;
  download_url: string | null;
}

// App settings (§ 9.9): where finished renders are also copied.
export interface OutputCopy {
  render_id: string;
  kind: "export" | "highlights";
  state: "copied" | "failed";
  filename: string | null;
  message: string | null;
  finished_at: string;
}

export interface AppSettings {
  output_folder: string | null;
  last_copy: OutputCopy | null;
}

export interface UpdateSettingsRequest {
  output_folder: string | null;
}

/** Storage groups and cleanup (contract § 9.13). */
export type StorageGroupId =
  "source_media" | "uploads" | "renders" | "working" | "kept" | "output_folder";

export interface StorageGroup {
  id: StorageGroupId;
  bytes: number;
  deletable: boolean;
}

export interface StorageVod {
  video_id: string;
  title: string | null;
  channel: string | null;
  bytes: number;
  in_use: boolean;
}

export interface StorageUsage {
  groups: StorageGroup[];
  vods: StorageVod[];
  free_bytes: number | null;
  busy: boolean;
}

export type StorageTarget = "source_media" | "uploads" | "renders" | "working";

export interface StorageCleanupRequest {
  target: StorageTarget;
  video_id?: string | null;
}

export interface StorageCleanupResult {
  target: StorageTarget;
  video_id: string | null;
  freed_bytes: number;
  deleted_files: number;
  failed_files: number;
  usage: StorageUsage;
}

/** `PUT /settings/twitch` (§ 9.12): the Twitch app's keys to check and save. */
export interface SaveTwitchKeysRequest {
  client_id: string;
  client_secret: string;
}

/** A provider the AI helper can use (#385, contract § 9.11). */
export interface AiProvider {
  provider: "deepseek";
  label: string;
  model_label: string;
}

/** `GET`/`PUT /ai-helper` (#385, § 9.11). The key itself is never returned. */
export interface AiHelperSettings {
  enabled: boolean;
  provider: AiProvider["provider"];
  key_saved: boolean;
  providers: AiProvider[];
}

/** `PUT /ai-helper`: leave `api_key` out to keep the saved key; `""` removes it. */
export interface UpdateAiHelperRequest {
  enabled: boolean;
  provider: AiProvider["provider"];
  api_key?: string | null;
}

/** `POST /ai-helper/test`: checks `api_key`, or the saved key when it's left out. */
export interface CheckAiKeyRequest {
  provider: AiProvider["provider"];
  api_key?: string | null;
}

export interface AiKeyCheck {
  ok: boolean;
  message: string;
}

export interface Health {
  status: "ok";
  schema_version: string;
  job_runner: "mock" | "pipeline";
  captions_available: boolean;
  /** Caption styles this server renders (#259, open enum); older servers omit it (classic). */
  caption_styles?: string[];
  /** Layouts this server renders (#259, open enum); job and profile layouts must be one. */
  layouts?: string[];
  /**
   * Whether this server's renders apply `caption_options` (#302): true in both runners from #313.
   * Every server stores and echoes them; older servers omit this (treat as false).
   */
  caption_options?: boolean;
}

export type PreflightStatus = "ok" | "warn" | "fail";

export interface PreflightCheck {
  name: string; // open enum
  label: string;
  status: PreflightStatus;
  message: string;
  fix: string | null;
  source?: string | null; // open enum: "config" | "managed" | "path" | "mixed" | null
}

export interface PreflightReport {
  status: PreflightStatus;
  checks: PreflightCheck[];
}

export type ToolSetupName = "ffmpeg" | "twitch_downloader" | "deno";
export type ToolSetupState = "idle" | "running" | "done" | "failed";

export interface ToolSetupRequest {
  tools?: ToolSetupName[] | null;
  force?: boolean;
}

export interface ToolSetupItem {
  tool: ToolSetupName;
  label: string;
  stage: string; // open enum: queued, checking, downloading, verifying, extracting, done, skipped, failed
  message: string;
  bytes_downloaded: number | null;
  bytes_total: number | null;
  fraction: number | null;
  error: ApiError | null;
}

export interface ToolSetupStatus {
  state: ToolSetupState;
  items: ToolSetupItem[];
  error: ApiError | null;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
}

export interface ChannelInfo {
  /** Missing from servers that only know Twitch channels. */
  platform?: "twitch" | "youtube";
  broadcaster_id: string;
  login: string;
  display_name: string;
  profile_image_url: string | null;
}

export interface ChannelVod {
  video_id: string;
  title: string;
  /** Null when YouTube gives no date. */
  created_at: string | null;
  /** The date is only as exact as YouTube's "3 weeks ago". */
  created_at_estimated?: boolean;
  /** Whether it was a live stream (always, on Twitch). */
  was_live?: boolean;
  duration_s: number;
  thumbnail_url: string | null;
  url: string;
  view_count: number;
  analyzed: boolean;
  last_job_id: string | null;
  /** The newest queued or running job of this VOD (#259); missing from older servers. */
  active_job_id?: string | null;
}

export interface ChannelVodsResponse {
  channel: ChannelInfo;
  vods: ChannelVod[];
  truncated: boolean;
}

// --- UI overhaul additions (#259) ------------------------------------------------------------

/** `GET /vods/lookup`: what the setup page shows about one VOD (§ 3.10). */
export interface VodInfo {
  video_id: string;
  title: string;
  broadcaster_id: string;
  broadcaster_login: string;
  broadcaster_display_name: string;
  profile_image_url: string | null;
  created_at: string;
  duration_s: number;
  thumbnail_url: string | null;
  /** The newest finished job of this VOD (any source or options), or null. */
  existing_job_id: string | null;
  /** When `existing_job_id` finished (#302); missing from older servers. */
  existing_job_finished_at?: string | null;
  /** The newest queued or running job of this VOD (#302), like `ChannelVod.active_job_id`. */
  active_job_id?: string | null;
}

export type MediaStatus = "ready" | "preparing" | "unavailable";

/** `GET /jobs/{job_id}/candidates/{candidate_id}/framing` (§ 6.7). */
export interface Framing {
  status: MediaStatus;
  source_width: number | null;
  source_height: number | null;
  facecam: Rect | null;
  /** Open enum: "detected" | "estimated" | "preset" | "configured". */
  facecam_source: string | null;
  /**
   * Where the streamer's face is, when the facecam came with one: an export without a
   * `facecam_crop` trims the facecam pane around it (§ 6.7). Optional: older servers omit it.
   */
  face?: Rect | null;
  /** Open enum: a layout name. */
  default_layout: string;
  /**
   * Share of the 1920 px output height the facecam pane gets in a `stacked` export with crop
   * overrides (§ 6.1): the facecam pane is 1080 x 1920·f, the gameplay pane 1080 x 1920·(1−f).
   */
  stacked_facecam_fraction: number;
  message: string | null;
  /**
   * How a `stacked` export of the candidate is framed, part by part, in VOD seconds (#313); null
   * for a configured facecam, a failed detection or while not ready. Older servers omit it.
   */
  parts?: FramedPart[] | null;
  /** Whether that facecam is the one remembered for the VOD or the channel (#313). */
  facecam_remembered?: FacecamRemembered | null;
  /**
   * Where the 9:16 crop of a `stacked` export is over the clip, for a clip of people talking to a
   * camera (no facecam); null for any other clip. Older servers omit it.
   */
  crop_path?: CropPathPoint[] | null;
}

/**
 * One move of a clip's crop (§ 6.7 `crop_path`): its middle starts moving to `x` (0-1 of the
 * frame's width) at `at_s` (VOD seconds) and is there `ease_s` later, 0 being at once.
 */
export interface CropPathPoint {
  at_s: number;
  x: number;
  ease_s: number;
}

/** The trim a framing is asked for (§ 6.7); without it, the candidate's own. */
export interface FramingParams {
  start_s: number;
  end_s: number;
}

/** One horizontal sprite of frame thumbnails across a timeline span (§ 6.8). */
export interface Filmstrip {
  status: MediaStatus;
  url: string | null;
  frame_count: number;
  /** While preparing, each tile's slot middle; once ready, the frame each tile shows. */
  frame_times_s: number[];
  tile_width: number | null;
  tile_height: number | null;
  /** `MediaUnavailableReason` (§ 5) when `unavailable`; optional on older servers. */
  reason?: string | null;
  /** Why it's `unavailable`, for the user; optional on older servers. */
  message?: string | null;
}

/** `GET /jobs/{job_id}/candidates/{candidate_id}/timeline` (§ 6.8). */
export interface ClipTimeline {
  status: "ready" | "unavailable";
  message: string | null;
  /** The span served: the request cut to the export bounds and to at most 180 s. */
  start_s: number;
  end_s: number;
  step_s: number;
  /** 0-1 audio peaks per step; null without audio. */
  waveform: number[] | null;
  /** Chat messages per second per step; null without chat, a null entry where unmeasured. */
  chat: (number | null)[] | null;
  filmstrip: Filmstrip;
}

export interface ClipTimelineParams {
  start_s?: number;
  end_s?: number;
}

/** One spoken word of a rendered clip's captions, in VOD seconds (§ 6.9). */
export interface CaptionWord {
  text: string;
  start_s: number;
  end_s: number;
}

/** One caption line as the render burned it in, in VOD seconds (§ 6.9). */
export interface CaptionLine {
  text: string;
  start_s: number;
  end_s: number;
  words: CaptionWord[];
}

/**
 * `GET /jobs/{job_id}/candidates/{candidate_id}/captions` (§ 6.9): the lines burned into the
 * candidate's newest finished captioned export. `preparing` while there is none yet but one is
 * queued or rendering (ask again, #349); `none` when there is neither.
 */
export interface ClipCaptions {
  status: "ready" | "preparing" | "none";
  export_id: string | null;
  start_s: number | null;
  end_s: number | null;
  lines: CaptionLine[];
}

/** A saved set of job options (§ 9.10). */
export interface Profile {
  profile_id: string;
  name: string;
  /** The three built-ins (`clips`, `clips_highlights`, `highlights`) can't be deleted. */
  builtin: boolean;
  outputs: JobOutputs;
  /** Must be one of `Health.layouts` when saved. */
  layout: OpenLayout | null;
  /** Must be one of `Health.caption_styles` when saved. */
  caption_style: OpenCaptionStyle | null;
  captions: boolean | null;
  clip_length: ClipLength;
  /** Caption colours and placement (#302); the built-ins have none. Missing on older servers. */
  caption_options?: CaptionOptions | null;
}

/** `GET`/`PUT /profiles` (§ 9.10). */
export interface ProfileSettings {
  profiles: Profile[];
  default_profile_id: string;
}

/** The body of `PUT /profiles`: the complete new list (1-8 profiles). */
export type UpdateProfilesRequest = ProfileSettings;

/** IDs of the built-in profiles, in their seeded order (§ 9.10). */
export const BUILTIN_PROFILE_IDS: readonly string[] = [
  "clips",
  "clips_highlights",
  "highlights",
];

/** Most profiles `PUT /profiles` accepts. */
export const MAX_PROFILES = 8;
