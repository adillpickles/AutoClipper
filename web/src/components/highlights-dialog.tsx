"use client";

// The highlights video dialog (PRD § 4, #72, restyled in #264): the top moments, all ticked
// with their current trims, an order toggle and a captions switch; then the render's progress
// and a download button. The server resolves and validates what is sent (§ 7.1 of the
// contract). Captions start as the job's automatic renders have them (#268), and when the job
// asked for a highlights video the dialog opens on that video instead of making another (a
// quiet "looking" state first, so the picker doesn't flash up before it). Trims are typed as
// VOD times (h:mm:ss, m:ss or seconds), like every other screen shows them.

import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { CaptionOptionsControl } from "@/components/pickers/caption-options";
import { PosterVideo } from "@/components/poster-video";
import { ShareMenu } from "@/components/share-menu";
import { Button, buttonClasses } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { ErrorState } from "@/components/ui/error-state";
import { CheckIcon, DownloadIcon } from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { inputClasses } from "@/components/ui/input";
import { ProgressBar, Spinner } from "@/components/ui/progress";
import { ordinal } from "@/components/ui/progress-pill";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { StatusChip } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import { createPollWaiter } from "@/lib/poll";
import { HIGHLIGHTS_STAGES } from "@/lib/api/stages";
import {
  CAPTION_STYLES,
  type Candidate,
  type CaptionOptions,
  type CaptionStyle,
  type CreateHighlightsRequest,
  type ExportAvailability,
  type HighlightsVideo,
} from "@/lib/api/types";
import {
  automaticHighlightsRequest,
  isHighlightsFor,
  normalizedCaptionOptions,
  type AutomaticOutputs,
} from "@/lib/automatic-outputs";
import { buildHighlightsFilename } from "@/lib/filenames";
import { formatTime, parseTime } from "@/lib/format";
import { rememberedTrims, type SavedTrim } from "@/lib/job-state";
import { titleFor } from "@/lib/reason";
import { renderProgressText } from "@/lib/render-progress";

/** The whole video's bound (§ 7.1). */
const MAX_TOTAL_S = 900;
/** How many of the job's newest highlights videos are checked for its automatic one. */
const FIND_AT_MOST = 5;
/** Default per-segment maximum when export bounds haven't loaded yet (§ 5, § 7.1). */
const DEFAULT_MAX_SEGMENT_S = 90;

const TRIM_INPUT = inputClasses({
  size: "sm",
  mono: true,
  fullWidth: false,
  className: "w-[5.75rem] px-2",
});

interface Trim {
  checked: boolean;
  start_s: number;
  end_s: number;
}

type Stage =
  /** Looking for the job's automatic highlights video before offering to make one. */
  | { kind: "looking" }
  | { kind: "picking" }
  | { kind: "making"; highlights: HighlightsVideo | null }
  | {
      kind: "done";
      download: string;
      duration_s: number;
      filename: string;
      captioned: boolean;
    }
  /** `request`: what the failed render was asked for, so Try again asks for it once more. */
  | {
      kind: "failed";
      message: string;
      request: CreateHighlightsRequest | null;
    };

function segmentBoundsFor(
  availability: ExportAvailability | undefined,
  vodDurationS: number,
): { minStartS: number; maxEndS: number; maxDurationS: number } {
  return {
    minStartS: availability?.min_start_s ?? 0,
    maxEndS: availability?.max_end_s ?? vodDurationS,
    maxDurationS: availability?.max_duration_s ?? DEFAULT_MAX_SEGMENT_S,
  };
}

function isWithinSegmentBounds(
  startS: number,
  endS: number,
  bounds: { minStartS: number; maxEndS: number; maxDurationS: number },
): boolean {
  return (
    Number.isFinite(startS) &&
    Number.isFinite(endS) &&
    startS >= bounds.minStartS &&
    endS <= bounds.maxEndS &&
    startS < endS &&
    endS - startS <= bounds.maxDurationS
  );
}

/** What `video` was asked for, to ask for it again (Try again) or adjust it. */
function requestOf(video: HighlightsVideo): CreateHighlightsRequest {
  return {
    job_id: video.job_id,
    segments: video.segments.map(({ candidate_id, start_s, end_s }) => ({
      candidate_id,
      start_s,
      end_s,
    })),
    order: video.order,
    captions: video.captions,
    // A style this client doesn't know is left to the server's default.
    ...(video.captions && isCaptionStyle(video.caption_style)
      ? { caption_style: video.caption_style }
      : {}),
    ...(video.captions && video.caption_options
      ? { caption_options: video.caption_options }
      : {}),
  };
}

function isCaptionStyle(
  style: string | null | undefined,
): style is CaptionStyle {
  return CAPTION_STYLES.some((known) => known === style);
}

function initialTrimFor(
  candidate: Candidate,
  saved: SavedTrim | undefined,
  bounds: { minStartS: number; maxEndS: number; maxDurationS: number },
): Trim {
  if (saved && isWithinSegmentBounds(saved.start_s, saved.end_s, bounds)) {
    return { checked: true, start_s: saved.start_s, end_s: saved.end_s };
  }
  return { checked: true, start_s: candidate.start_s, end_s: candidate.end_s };
}

export function HighlightsDialog({
  jobId,
  videoId,
  channelName,
  vodCreatedAt,
  vodDurationS,
  candidates,
  initialTrims,
  exportBounds,
  captionsStatus = "available",
  automatic = null,
  findLatest = false,
  onClose,
}: {
  jobId: string;
  videoId: string;
  channelName?: string | null;
  vodCreatedAt?: string | null;
  vodDurationS: number;
  candidates: Candidate[];
  initialTrims?: Record<string, SavedTrim>;
  exportBounds?: Record<string, ExportAvailability>;
  captionsStatus?: "checking" | "available" | "unavailable" | "unknown";
  /** The job's automatic renders (§ 6.1a): their captions, style and highlights video. */
  automatic?: AutomaticOutputs | null;
  /**
   * Also look for the newest video made here earlier, so reopening the dialog shows it (or its
   * render's progress) instead of an empty picker. The results page sets it.
   */
  findLatest?: boolean;
  onClose: () => void;
}) {
  const captionsAllowed =
    captionsStatus === "available" || captionsStatus === "unknown";
  // Store only in-dialog edits so trims arriving asynchronously from remembered exports
  // apply automatically until the user edits that row in the picker.
  const [overrides, setOverrides] = useState<Record<string, Partial<Trim>>>({});
  const effectiveInitialTrims = initialTrims ?? rememberedTrims(jobId);
  const trims: Record<string, Trim> = Object.fromEntries(
    candidates.map((candidate) => {
      const bounds = segmentBoundsFor(
        exportBounds?.[candidate.candidate_id],
        vodDurationS,
      );
      const base = initialTrimFor(
        candidate,
        effectiveInitialTrims[candidate.candidate_id],
        bounds,
      );
      const override = overrides[candidate.candidate_id];
      return [candidate.candidate_id, { ...base, ...override }];
    }),
  );
  const [order, setOrder] = useState<"chronological" | "rank">("chronological");
  // Until the switch is touched, captions are as the job's automatic renders have them, so the
  // default request is the automatic video's and the server returns it (§ 6.1a, § 7.1).
  const [captionsChoice, setCaptions] = useState<boolean | null>(null);
  const captions = captionsChoice ?? automatic?.captions ?? false;
  const captionStyle = automatic?.caption_style ?? null;
  // The caption colours and placement (§ 6.6a): the job's, as its automatic video has them, until
  // the user picks (undefined follows the job's), so the default request still matches that video.
  const [optionsChoice, setOptionsChoice] = useState<
    CaptionOptions | null | undefined
  >(undefined);
  const captionOptions =
    optionsChoice === undefined
      ? normalizedCaptionOptions(automatic?.caption_options)
      : optionsChoice;
  // Whether this server renders them (`Health.caption_options`); assumed until it answers.
  const [optionsSupported, setOptionsSupported] = useState(true);
  useEffect(() => {
    let cancelled = false;
    // From a settled promise, so a failure of any kind lands in `catch`.
    Promise.resolve()
      .then(() => getApiClient().getHealth())
      .then((health) => {
        if (!cancelled) setOptionsSupported(health.caption_options === true);
      })
      .catch(() => {
        // Unknown: keep offering them; the server ignores what it can't render.
      });
    return () => {
      cancelled = true;
    };
  }, []);
  // The job asked for a highlights video, so the server made one when the analysis finished
  // (§ 6.1a): find it and show it instead of making another. It's the job's automatic request,
  // the top moments as generated; a waiting one is asked for again, which moves it up the
  // render queue. Looked for until one search runs to the end (a search cut short, e.g. by
  // StrictMode's second effect run in development, doesn't count), and shown only while
  // nothing else has started.
  const lookedFor = useRef(false);
  const automaticRequest =
    automatic?.highlights === true
      ? automaticHighlightsRequest(
          jobId,
          candidates,
          (candidate) => exportBounds?.[candidate.candidate_id],
          automatic,
        )
      : null;
  const automaticKey = automaticRequest
    ? JSON.stringify(automaticRequest)
    : null;
  // A video made here earlier is looked for too, so reopening the dialog shows it (or its
  // render's progress) instead of an empty picker, even once the VOD's video is gone: a
  // finished file plays and downloads without it.
  const lookKey = automaticKey ?? (findLatest ? "latest" : null);
  // Looking only while there's something to look for; otherwise the picker shows at once.
  const [stage, setStage] = useState<Stage>(() =>
    lookKey !== null ? { kind: "looking" } : { kind: "picking" },
  );
  if (stage.kind === "looking" && lookKey === null) {
    setStage({ kind: "picking" });
  }
  const running = useRef(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const downloadRef = useRef<HTMLAnchorElement | null>(null);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const previousStage = useRef<Stage["kind"]>(stage.kind);
  const [polls] = useState(createPollWaiter);

  // Each stage replaces the controls of the one before, so the focused control (say the
  // "Make highlights video" button) disappears. Move focus to the new stage's main control,
  // or to the dialog body, so keyboard users stay inside the dialog. A layout effect, so focus
  // moves in the same commit that removes the old control and never drops to <body> between.
  useLayoutEffect(() => {
    if (previousStage.current === stage.kind) return;
    previousStage.current = stage.kind;
    const target =
      stage.kind === "done"
        ? downloadRef.current
        : stage.kind === "failed"
          ? retryRef.current
          : bodyRef.current;
    (target ?? bodyRef.current)?.focus();
  }, [stage.kind]);

  // Unmounting (closing) cancels any in-flight render's polling: the pending wait is cancelled
  // so no further poll runs. The cleanup runs only when the dialog truly unmounts (not on
  // parent rerenders), or polling would stop early. Escape and focus handling live in the
  // shared Dialog.
  useEffect(() => {
    return () => {
      running.current = false;
      polls.cancelAll();
    };
  }, [polls]);

  const segments = candidates
    .filter((candidate) => trims[candidate.candidate_id]?.checked)
    .map((candidate) => ({
      candidate_id: candidate.candidate_id,
      start_s: trims[candidate.candidate_id].start_s,
      end_s: trims[candidate.candidate_id].end_s,
    }));
  // A new video needs each ticked moment's video (a finished one doesn't, above).
  const goneCount = segments.filter(
    (segment) => exportBounds?.[segment.candidate_id]?.status === "unavailable",
  ).length;
  const sourceGone = goneCount > 0;
  const invalidSegment = segments.find((segment) => {
    const bounds = segmentBoundsFor(
      exportBounds?.[segment.candidate_id],
      vodDurationS,
    );
    return !isWithinSegmentBounds(segment.start_s, segment.end_s, bounds);
  });
  const totalS = segments.reduce(
    (sum, segment) => sum + (segment.end_s - segment.start_s),
    0,
  );

  /**
   * Start or pick up a render with `first`, then poll it until it's done or failed. `request` is
   * what it was asked for, kept for Try again and Adjust the moments.
   */
  async function follow(
    first: () => Promise<HighlightsVideo>,
    request: CreateHighlightsRequest | null,
  ) {
    if (running.current) return;
    running.current = true;
    setStage({ kind: "making", highlights: null });
    const client = getApiClient();
    try {
      let current = await first();
      while (
        running.current &&
        current.state !== "done" &&
        current.state !== "failed"
      ) {
        setStage({ kind: "making", highlights: current });
        await polls.wait(POLL_INTERVAL_MS);
        if (!running.current) return;
        current = await client.getHighlights(current.highlights_id);
      }
      if (!running.current) return;
      if (current.state === "failed") {
        setStage({
          kind: "failed",
          message:
            current.error?.message ?? "Rendering the highlights video failed.",
          request: request ?? requestOf(current),
        });
        return;
      }
      setStage({
        kind: "done",
        download: client.resolveUrl(current.download_url ?? ""),
        duration_s: current.duration_s ?? 0,
        captioned: current.captions,
        filename:
          current.filename ??
          buildHighlightsFilename({
            channel: channelName ?? null,
            createdAt: vodCreatedAt ?? null,
            fallbackId: videoId,
          }),
      });
    } catch (error) {
      if (!running.current) return;
      const message =
        error instanceof ApiRequestError
          ? error.error.message
          : SERVER_UNREACHABLE_MESSAGE;
      setStage({ kind: "failed", message, request });
    } finally {
      running.current = false;
    }
  }

  /** Ask for `request`, by default the picker's moments, order and captions. */
  function make(request: CreateHighlightsRequest = pickedRequest()) {
    void follow(
      async () => (await getApiClient().createHighlights(request)).highlights,
      request,
    );
  }

  function pickedRequest(): CreateHighlightsRequest {
    const captioned = captionsAllowed ? captions : false;
    return {
      job_id: jobId,
      segments,
      order,
      captions: captioned,
      ...(captioned && captionStyle ? { caption_style: captionStyle } : {}),
      // Left out when they're the style's own look, as the automatic video asks (§ 6.1a).
      ...(captioned && captionOptions
        ? { caption_options: captionOptions }
        : {}),
    };
  }

  /** Back to the picker, set to `request`'s moments, trims, order and captions. */
  function adjust(request: CreateHighlightsRequest | null) {
    if (request?.segments) {
      const picked = new Map(
        request.segments.map((segment) => [segment.candidate_id, segment]),
      );
      setOverrides(
        Object.fromEntries(
          candidates.map((candidate) => {
            const segment = picked.get(candidate.candidate_id);
            return [
              candidate.candidate_id,
              segment
                ? {
                    checked: true,
                    start_s: segment.start_s,
                    end_s: segment.end_s,
                  }
                : { checked: false },
            ];
          }),
        ),
      );
      setOrder(request.order ?? "chronological");
      setCaptions(request.captions ?? false);
      if (request.captions)
        setOptionsChoice(normalizedCaptionOptions(request.caption_options));
    }
    setStage({ kind: "picking" });
  }

  // Picks up the found video with the latest `follow`, without making the search an effect of
  // every render. A waiting automatic video is asked for again (`promote`), which moves it up
  // the render queue (§ 6.1a).
  const showFound = useEffectEvent(
    (video: HighlightsVideo, promote: CreateHighlightsRequest | null) => {
      void follow(
        async () =>
          video.state === "queued" && promote !== null
            ? (await getApiClient().createHighlights(promote)).highlights
            : video,
        promote ?? requestOf(video),
      );
    },
  );

  useEffect(() => {
    if (lookKey === null || lookedFor.current) return;
    // With `findLatest`, the newest video made here wins: one the user made, else the job's
    // automatic one (`request`), else (an older server that doesn't mark automatic renders)
    // the newest of all. Without it, only the automatic one.
    const request =
      lookKey === "latest"
        ? null
        : (JSON.parse(lookKey) as CreateHighlightsRequest);
    const client = getApiClient();
    let cancelled = false;
    void (async () => {
      try {
        const [summary] = await client.getJobStatuses([jobId]);
        if (cancelled) return;
        const listed = (summary?.highlights ?? [])
          .filter(
            (entry) =>
              entry.state === "queued" ||
              entry.state === "running" ||
              (entry.state === "done" && entry.file_available),
          )
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .slice(0, FIND_AT_MOST);
        let newest: HighlightsVideo | null = null;
        let automaticVideo: HighlightsVideo | null = null;
        for (const entry of listed) {
          const video = await client.getHighlights(entry.render_id);
          if (cancelled) return;
          newest ??= video;
          const isAutomatic =
            request !== null && isHighlightsFor(video, request);
          if (isAutomatic) {
            automaticVideo ??= video;
            if (!findLatest) break;
          } else if (findLatest && entry.automatic !== true) {
            // The newest one the user made (or, from an older server, one that isn't the
            // automatic request's).
            lookedFor.current = true;
            if (!running.current) showFound(video, null);
            return;
          }
        }
        const found =
          automaticVideo ?? (findLatest && request === null ? newest : null);
        if (found !== null) {
          lookedFor.current = true;
          if (!running.current)
            showFound(found, found === automaticVideo ? request : null);
          return;
        }
      } catch {
        // Not found, or the server didn't answer: the user can make it as usual.
        if (cancelled) return;
      }
      lookedFor.current = true;
      setStage((current) =>
        current.kind === "looking" ? { kind: "picking" } : current,
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [lookKey, jobId, findLatest]);

  const sequence = sequenceFor(candidates, trims, order);
  const overBudget = !invalidSegment && totalS > MAX_TOTAL_S;
  const canMake =
    segments.length > 0 &&
    totalS <= MAX_TOTAL_S &&
    invalidSegment === undefined &&
    !sourceGone;

  // One status line under the title while the video is made. Picking explains itself behind
  // (i) tips, and a finished video says so once, beside its player.
  const status =
    stage.kind === "making" && stage.highlights?.state === "queued"
      ? "Queued. It starts on its own when the renders ahead of it finish."
      : stage.kind === "making" && stage.highlights?.state === "running"
        ? // The stage itself is shown in the progress panel below.
          "Rendering your highlights video."
        : undefined;

  return (
    <Dialog
      labelledBy="highlights-title"
      describedBy={status ? "highlights-status" : undefined}
      onClose={onClose}
      size="lg"
    >
      <DialogHeader
        titleId="highlights-title"
        title="Highlights video"
        descriptionId="highlights-status"
        description={status}
        onClose={onClose}
      />

      <div
        ref={bodyRef}
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-5 focus:outline-none sm:px-6"
      >
        {stage.kind === "looking" && (
          <div
            role="status"
            className="flex items-center gap-3 py-2 text-sm text-ink-secondary"
          >
            <Spinner />
            <p>Looking for this analysis&apos;s highlights video…</p>
          </div>
        )}

        {stage.kind === "picking" && (
          <>
            <section
              aria-label="Preview of the video"
              className="flex flex-col gap-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  <SegmentedToggle
                    label="Order"
                    size="sm"
                    options={ORDER_OPTIONS}
                    value={order}
                    onChange={setOrder}
                  />
                  <InfoTip label="About the highlights video">
                    One 16:9 video from the ticked moments, joined in the chosen
                    order, up to {formatTime(MAX_TOTAL_S)} long.
                  </InfoTip>
                </div>
                {/* The length against the 15-minute limit, as a small meter beside the total. */}
                <div className="flex items-center gap-2.5">
                  <LengthMeter totalS={totalS} />
                  <p className="text-sm text-ink-secondary tabular-nums">
                    {formatTime(totalS)} / {formatTime(MAX_TOTAL_S)} max
                  </p>
                </div>
              </div>

              <SequencePreview sequence={sequence} />
            </section>

            {/* Named by "Moments" alone, not the (i) button's label too. */}
            <fieldset
              aria-labelledby="highlights-moments"
              className="flex min-w-0 flex-col gap-2"
            >
              <legend className="mb-2 flex items-center gap-1 text-sm font-medium text-ink-primary">
                <span id="highlights-moments">Moments</span>
                <InfoTip label="About the moments">
                  Untick a moment to leave it out, or edit its start and end
                  (h:mm:ss, m:ss or seconds) to trim it.
                </InfoTip>
              </legend>
              <ul
                role="list"
                className="flex flex-col divide-y divide-border-subtle overflow-hidden rounded-card border border-border-subtle"
              >
                {candidates.map((candidate) => {
                  const trim = trims[candidate.candidate_id];
                  const segBounds = segmentBoundsFor(
                    exportBounds?.[candidate.candidate_id],
                    vodDurationS,
                  );
                  const isTrimmed =
                    Math.abs(trim.start_s - candidate.start_s) > 1e-6 ||
                    Math.abs(trim.end_s - candidate.end_s) > 1e-6;
                  const position = sequence.findIndex(
                    (item) => item.candidate_id === candidate.candidate_id,
                  );
                  return (
                    <li
                      key={candidate.candidate_id}
                      className={`grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-3 py-2.5 transition-colors sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:px-4 ${
                        trim.checked ? "" : "bg-surface-canvas/40"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={trim.checked}
                        onChange={(event) =>
                          setOverrides((current) => ({
                            ...current,
                            [candidate.candidate_id]: {
                              ...current[candidate.candidate_id],
                              checked: event.target.checked,
                            },
                          }))
                        }
                        aria-label={`Include moment at ${formatTime(trim.start_s)}`}
                        className="size-4 cursor-pointer accent-[var(--accent)]"
                      />
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className={`flex h-5 min-w-7 shrink-0 items-center justify-center rounded-pill px-1.5 text-2xs font-semibold tabular-nums ${
                            trim.checked
                              ? "bg-surface-elevated text-ink-primary"
                              : "bg-surface-control text-ink-tertiary"
                          }`}
                        >
                          #{candidate.rank}
                        </span>
                        <div className="flex min-w-0 flex-col">
                          <span
                            className={`truncate text-sm font-medium ${
                              trim.checked
                                ? "text-ink-primary"
                                : "text-ink-tertiary line-through decoration-ink-tertiary/50"
                            }`}
                          >
                            {titleFor(candidate)}
                          </span>
                          <span className="text-sm text-ink-tertiary">
                            {trim.checked && position >= 0
                              ? `Plays ${ordinal(position + 1)}`
                              : "Left out"}
                            {isTrimmed && (
                              <span className="ml-2 font-medium text-ink-secondary">
                                Trimmed
                              </span>
                            )}
                          </span>
                        </div>
                      </div>
                      <div className="col-span-2 flex flex-wrap items-center gap-2 pl-7 sm:col-span-1 sm:pl-0">
                        <TimeField
                          label={`Start of moment #${candidate.rank}`}
                          valueS={trim.start_s}
                          disabled={!trim.checked}
                          invalid={
                            trim.checked &&
                            (trim.start_s < segBounds.minStartS ||
                              trim.start_s >= trim.end_s)
                          }
                          onCommit={(seconds) =>
                            setOverrides((current) => ({
                              ...current,
                              [candidate.candidate_id]: {
                                ...current[candidate.candidate_id],
                                start_s: seconds,
                              },
                            }))
                          }
                        />
                        <span aria-hidden="true" className="text-ink-tertiary">
                          –
                        </span>
                        <TimeField
                          label={`End of moment #${candidate.rank}`}
                          valueS={trim.end_s}
                          disabled={!trim.checked}
                          invalid={
                            trim.checked &&
                            (trim.end_s > segBounds.maxEndS ||
                              trim.end_s - trim.start_s >
                                segBounds.maxDurationS)
                          }
                          onCommit={(seconds) =>
                            setOverrides((current) => ({
                              ...current,
                              [candidate.candidate_id]: {
                                ...current[candidate.candidate_id],
                                end_s: seconds,
                              },
                            }))
                          }
                        />
                        <span
                          className="w-12 text-right text-sm text-ink-secondary tabular-nums"
                          title={`Ends at ${formatTime(trim.end_s)} in the stream`}
                        >
                          {formatTime(trim.end_s - trim.start_s)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </fieldset>

            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 flex-col">
                <span
                  id="highlights-captions-label"
                  className="text-sm font-medium text-ink-primary"
                >
                  Burn in captions
                </span>
                {captionsStatus === "checking" && (
                  <span className="text-sm text-ink-tertiary">Checking…</span>
                )}
                {captionsStatus === "unavailable" && (
                  <span className="text-sm text-ink-tertiary">
                    Needs uv sync --extra captions and FFmpeg with libass
                  </span>
                )}
              </div>
              <Switch
                id="highlights-captions"
                aria-labelledby="highlights-captions-label"
                checked={captionsAllowed ? captions : false}
                disabled={!captionsAllowed}
                onCheckedChange={setCaptions}
              />
            </div>
            {captionsAllowed && captions && (
              <CaptionOptionsControl
                style={captionStyle ?? "classic"}
                value={captionOptions}
                onChange={(next) => setOptionsChoice(next)}
                layout={null}
                unsupported={!optionsSupported}
              />
            )}
          </>
        )}

        {stage.kind === "making" && (
          <HighlightsProgressPanel highlights={stage.highlights} />
        )}

        {stage.kind === "failed" && (
          <div aria-live="polite">
            <ErrorState
              title="Couldn't make the highlights video"
              message={stage.message}
              primaryAction={
                <Button
                  ref={retryRef}
                  size="sm"
                  onClick={() => make(stage.request ?? undefined)}
                >
                  Try again
                </Button>
              }
              secondaryAction={
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => adjust(stage.request)}
                >
                  Adjust the moments
                </Button>
              }
            />
          </div>
        )}

        {stage.kind === "done" && (
          <section
            aria-label="Your highlights video"
            className="flex flex-col gap-4"
          >
            {/* Watch it here before downloading (16:9, the file's own frame as the poster).
                `key`: a new render gets a fresh poster. */}
            <div className="relative aspect-video w-full overflow-hidden rounded-card bg-surface-media">
              <PosterVideo
                key={stage.download}
                src={stage.download}
                label="Highlights video"
                posterWidth={960}
              />
            </div>
            <div className="flex flex-col items-start gap-3" aria-live="polite">
              <p className="flex items-center gap-2 text-sm text-ink-secondary">
                <CheckIcon className="size-4 text-status-done" />
                The highlights video is ready ({formatTime(stage.duration_s)}
                {stage.captioned ? " · captioned" : ""}).
              </p>
              <div className="flex flex-wrap gap-2">
                <a
                  href={stage.download}
                  download={stage.filename}
                  ref={downloadRef}
                  className={buttonClasses({ size: "md" })}
                >
                  <DownloadIcon />
                  Download
                </a>
                <ShareMenu
                  fileUrl={stage.download}
                  filename={stage.filename}
                  title="Stream highlights"
                  channel={channelName}
                  videoId={videoId}
                  subject="the highlights video"
                />
                <Button
                  variant="ghost"
                  onClick={() => setStage({ kind: "picking" })}
                >
                  Make a different one
                </Button>
              </div>
            </div>
          </section>
        )}
      </div>

      {stage.kind === "picking" && (
        <div className="flex flex-col gap-3 border-t border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p
            className={`text-sm ${
              sourceGone || invalidSegment || overBudget
                ? "font-medium text-status-warning"
                : "text-ink-secondary"
            }`}
            aria-live="polite"
          >
            {segments.length === 0
              ? "Tick at least one moment."
              : sourceGone
                ? goneCount === segments.length
                  ? "This stream's video isn't available, so a new video can't be made."
                  : "Some ticked moments' video isn't available. Untick them to make the video."
                : invalidSegment
                  ? "Check that each ticked moment stays within its allowed range and max length."
                  : `${segments.length} ${
                      segments.length === 1 ? "moment" : "moments"
                    } · ${formatTime(totalS)} together`}
            {overBudget && !sourceGone && " · over 15 minutes, untick some"}
          </p>
          <Button
            onClick={() => make()}
            disabled={!canMake}
            className="w-full sm:w-auto"
          >
            Make highlights video
          </Button>
        </div>
      )}
    </Dialog>
  );
}

const ORDER_OPTIONS = [
  { value: "chronological", label: "Stream order" },
  { value: "rank", label: "Best first" },
] as const;

/**
 * A VOD time field (h:mm:ss) that takes h:mm:ss, m:ss or plain seconds. What's typed applies on
 * Enter or when the field loses focus; something that isn't a time is marked on Enter and put
 * back on blur, Escape puts back the last value.
 */
function TimeField({
  label,
  valueS,
  disabled,
  invalid,
  onCommit,
}: {
  label: string;
  valueS: number;
  disabled: boolean;
  /** The committed value is outside what the server accepts. */
  invalid: boolean;
  onCommit: (seconds: number) => void;
}) {
  const id = useId();
  const [text, setText] = useState<string | null>(null);
  const [unreadable, setUnreadable] = useState(false);

  function commit(revert: boolean) {
    if (text === null) return;
    const seconds = parseTime(text);
    if (seconds === null) {
      if (revert) {
        setText(null);
        setUnreadable(false);
      } else {
        setUnreadable(true);
      }
      return;
    }
    // Typing back what's shown keeps the moment's exact (sub-second) time.
    if (text.trim() !== formatTime(valueS)) onCommit(seconds);
    setText(null);
    setUnreadable(false);
  }

  return (
    <>
      <label className="sr-only" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type="text"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        aria-invalid={unreadable || invalid || undefined}
        value={text ?? formatTime(valueS)}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          setText(event.target.value);
          setUnreadable(false);
        }}
        onBlur={() => commit(true)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit(false);
          } else if (event.key === "Escape" && text !== null) {
            // Only the field's edit: the dialog stays open.
            event.preventDefault();
            event.stopPropagation();
            event.nativeEvent.stopImmediatePropagation();
            setText(null);
            setUnreadable(false);
          }
        }}
        className={TRIM_INPUT}
      />
    </>
  );
}

/**
 * The ticked moments in the order the video will play them: stream order sorts by start
 * time, best first by rank. Durations are clamped at zero so a half-typed trim never draws
 * a negative block.
 */
export function sequenceFor(
  candidates: Candidate[],
  trims: Record<string, { checked: boolean; start_s: number; end_s: number }>,
  order: "chronological" | "rank",
): { candidate_id: string; rank: number; duration_s: number }[] {
  const ticked = candidates.filter((c) => trims[c.candidate_id]?.checked);
  const sorted = [...ticked].sort((a, b) =>
    order === "rank"
      ? a.rank - b.rank
      : trims[a.candidate_id].start_s - trims[b.candidate_id].start_s,
  );
  return sorted.map((candidate) => {
    const trim = trims[candidate.candidate_id];
    const duration = trim.end_s - trim.start_s;
    return {
      candidate_id: candidate.candidate_id,
      rank: candidate.rank,
      duration_s: Number.isFinite(duration) ? Math.max(0, duration) : 0,
    };
  });
}

/** The finished video as a strip: one block per moment, as wide as it is long. */
function SequencePreview({
  sequence,
}: {
  sequence: { candidate_id: string; rank: number; duration_s: number }[];
}) {
  if (sequence.length === 0) {
    return (
      <div className="flex h-12 items-center justify-center rounded-card border border-dashed border-border-strong text-sm text-ink-tertiary">
        No moments ticked
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <p aria-hidden="true" className="text-xs text-ink-tertiary">
        Play order
      </p>
      {/* On a phone the lengths are left out, so the blocks are shorter and the ranks drop
          their "#", which keeps ten of them ("10" included) inside the strip. */}
      <ol
        aria-label="Play order"
        className="flex h-12 gap-[3px] overflow-hidden rounded-card bg-surface-canvas p-[3px] max-sm:h-9"
      >
        {sequence.map((item, index) => (
          <li
            key={item.candidate_id}
            aria-label={`${ordinal(index + 1)}: moment #${item.rank}, ${formatTime(item.duration_s)}`}
            style={{ flexGrow: Math.max(item.duration_s, 1) }}
            className={`flex min-w-7 basis-0 flex-col justify-between overflow-hidden rounded-[0.4375rem] border border-accent/60 px-1.5 py-1 text-ink-primary max-sm:items-center max-sm:justify-center max-sm:px-0.5 ${
              index % 2 === 0 ? "bg-accent/30" : "bg-accent/20"
            }`}
          >
            <span className="text-2xs leading-4 font-bold tabular-nums">
              <span className="max-sm:hidden">#</span>
              {item.rank}
            </span>
            <span className="truncate text-2xs leading-3 text-ink-secondary tabular-nums max-sm:hidden">
              {formatTime(item.duration_s)}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** How much of the 15-minute limit the ticked moments fill; amber once it's full. */
function LengthMeter({ totalS }: { totalS: number }) {
  const fill = Math.min(1, totalS / MAX_TOTAL_S);
  return (
    <div
      aria-hidden="true"
      className="h-1.5 w-16 overflow-hidden rounded-pill bg-surface-control"
    >
      <div
        className={`h-full rounded-pill transition-[width] duration-300 ease-out motion-reduce:transition-none ${fill >= 1 ? "bg-status-warning" : "bg-accent"}`}
        style={{ width: `${Math.round(fill * 100)}%` }}
      />
    </div>
  );
}

function HighlightsProgressPanel({
  highlights,
}: {
  highlights: HighlightsVideo | null;
}) {
  if (highlights === null) {
    return (
      <div className="flex items-center gap-3 py-2 text-sm" aria-live="polite">
        <Spinner />
        <p className="font-medium text-ink-primary">
          Starting highlights render…
        </p>
      </div>
    );
  }

  const isQueued = highlights.state === "queued";
  const progress = highlights.progress;
  const current = progress?.stage_index ?? 0;
  const fraction = progress?.stage_fraction ?? null;
  const { label, step } = renderProgressText(progress, "Starting the render…");

  return (
    <div
      aria-live="polite"
      className="flex flex-col gap-4 rounded-card border border-border-subtle p-4 sm:p-5"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <StatusChip status={isQueued ? "queued" : "running"}>
              {isQueued ? "Queued" : (step ?? "Rendering")}
            </StatusChip>
            {!isQueued && (
              <p className="text-sm font-medium text-ink-primary">{label}</p>
            )}
          </div>
        </div>
      </div>

      {!isQueued && fraction !== null && progress && (
        <ProgressBar value={fraction * 100} label={progress.message} />
      )}

      <ol role="list" className="flex flex-col gap-2 text-sm">
        {HIGHLIGHTS_STAGES.map((stage, index) => {
          const stepNumber = index + 1;
          const skipped =
            stage.stage === "transcribing" && !highlights.captions;
          const done = !isQueued && stepNumber < current;
          const active = !isQueued && stepNumber === current;
          return (
            <li
              key={stage.stage}
              className={`flex items-center gap-2.5 ${
                skipped
                  ? "text-ink-tertiary"
                  : done
                    ? "text-ink-secondary"
                    : active
                      ? "font-semibold text-ink-primary"
                      : "text-ink-tertiary"
              }`}
            >
              <span
                aria-hidden="true"
                className={`flex size-4 shrink-0 items-center justify-center rounded-pill text-2xs ${
                  done
                    ? "bg-status-done text-primary-ink"
                    : active
                      ? "border border-status-running text-status-running"
                      : "border border-border-strong"
                }`}
              >
                {skipped ? "–" : done ? "✓" : active ? "•" : ""}
              </span>
              <span>
                {stage.message}
                {skipped ? " (off)" : ""}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
