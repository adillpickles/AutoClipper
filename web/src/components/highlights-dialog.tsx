"use client";

// The highlights video dialog (PRD § 4, #72, redesigned in #352): one list of the top moments,
// all ticked with their current trims (a thumbnail, the rank and the length on each), the play
// order with its toggle, a captions switch and one primary "Make highlights video" button; then
// the render's progress and the finished video. The server resolves and validates what is sent
// (§ 7.1 of the contract). Captions start as the job's automatic renders have them (#268), and
// when the job asked for a highlights video the dialog opens on that video instead of making
// another (a quiet "looking" state first, so the picker doesn't flash up before it). Trims are
// typed as VOD times (h:mm:ss, m:ss or seconds), like every other screen shows them.
//
// The render itself is followed by `render` (`useHighlightsRender`), which the results page
// holds: closing the dialog leaves it running, the toolbar shows it, and reopening shows it here.

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { CaptionOptionsControl } from "@/components/pickers/caption-options";
import { PosterVideo } from "@/components/poster-video";
import { HighlightsProgressPanel } from "@/components/progress/highlights-progress";
import { ShareMenu } from "@/components/share-menu";
import { Button, buttonClasses, FOCUS_RING } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { ErrorState } from "@/components/ui/error-state";
import { CheckIcon, DownloadIcon, EditIcon } from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { inputClasses } from "@/components/ui/input";
import { MediaChip } from "@/components/ui/media-tile";
import { Spinner } from "@/components/ui/progress";
import { ordinal } from "@/components/ui/progress-pill";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { Switch } from "@/components/ui/switch";
import { getApiClient } from "@/lib/api/client";
import type {
  Candidate,
  CaptionOptions,
  CreateHighlightsRequest,
  ExportAvailability,
  HighlightsVideo,
} from "@/lib/api/types";
import {
  automaticHighlightsRequest,
  isHighlightsFor,
  normalizedCaptionOptions,
  type AutomaticOutputs,
} from "@/lib/automatic-outputs";
import { buildHighlightsFilename } from "@/lib/filenames";
import { formatTime, parseTime } from "@/lib/format";
import { highlightsEditHref } from "@/lib/highlights-edit";
import {
  clearHighlightsDraft,
  clearRememberedTrim,
  highlightsDraft,
  isTrimReset,
  markHighlightsEditing,
  rememberHighlightsDraft,
  rememberedTrims,
  rememberTrim,
  type SavedTrim,
} from "@/lib/job-state";
import { titleFor } from "@/lib/reason";
import { useMediaQuery } from "@/lib/use-media-query";
import {
  requestOf,
  useHighlightsRender,
  type HighlightsRender,
  type HighlightsRenderControl,
} from "@/lib/use-highlights-render";

/** The whole video's bound (§ 7.1). */
const MAX_TOTAL_S = 900;
/** How many of the job's newest highlights videos are checked for its automatic one. */
const FIND_AT_MOST = 5;
/** How long a finger rests on a play-order tile to pick it up, when a swipe scrolls the strip. */
const HOLD_MS = 300;
/** Default per-segment maximum when export bounds haven't loaded yet (§ 5, § 7.1). */
const DEFAULT_MAX_SEGMENT_S = 90;

const TRIM_INPUT = inputClasses({
  size: "sm",
  mono: true,
  fullWidth: false,
  className: "w-[5.75rem] px-2",
});

/** The order moments play in: stream order, best first, or the user's own order. */
type Order = "chronological" | "rank" | "custom";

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
  | {
      kind: "failed";
      message: string;
      request: CreateHighlightsRequest | null;
      highlightsId: string | null;
    };

/** What the dialog shows: the search, the picker, or the render `render` follows. */
type View = "looking" | "picking" | "render";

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

/** The IDs of the best-ranked moments whose lengths fit in one highlights video together. */
function fittingMoments(
  candidates: readonly Candidate[],
  trimOf: (candidate: Candidate) => Trim,
): ReadonlySet<string> {
  const fitting = new Set<string>();
  let totalS = 0;
  for (const candidate of [...candidates].sort((a, b) => a.rank - b.rank)) {
    const { start_s, end_s } = trimOf(candidate);
    if (totalS + (end_s - start_s) > MAX_TOTAL_S) continue;
    totalS += end_s - start_s;
    fitting.add(candidate.candidate_id);
  }
  return fitting;
}

/** The stage `render` is at, once the dialog shows it. */
function renderStage(
  render: Exclude<HighlightsRender, { phase: "idle" }>,
  filenameFor: (video: HighlightsVideo) => string,
): Stage {
  switch (render.phase) {
    case "starting":
      return { kind: "making", highlights: null };
    case "failed":
      return {
        kind: "failed",
        message: render.message,
        request: render.request,
        highlightsId: render.highlightsId,
      };
    case "following": {
      const video = render.video;
      if (video.state !== "done") return { kind: "making", highlights: video };
      return {
        kind: "done",
        download: getApiClient().resolveUrl(video.download_url ?? ""),
        duration_s: video.duration_s ?? 0,
        captioned: video.captions,
        filename: filenameFor(video),
      };
    }
  }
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
  thumbnails,
  captionsStatus = "available",
  automatic = null,
  findLatest = false,
  render: heldRender,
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
  /** Each moment's picture for its row, by candidate ID; a plain frame where there's none. */
  thumbnails?: Record<string, ReactNode>;
  captionsStatus?: "checking" | "available" | "unavailable" | "unknown";
  /** The job's automatic renders (§ 6.1a): their captions, style and highlights video. */
  automatic?: AutomaticOutputs | null;
  /**
   * Also look for the newest video made here earlier, so reopening the dialog shows it (or its
   * render's progress) instead of an empty picker. The results page sets it.
   */
  findLatest?: boolean;
  /**
   * The render, held by the page so it outlives the dialog (#352). Without it the dialog follows
   * its own, which stops when it closes.
   */
  render?: HighlightsRenderControl;
  onClose: () => void;
}) {
  const router = useRouter();
  const ownRender = useHighlightsRender();
  const control = heldRender ?? ownRender;
  const captionsAllowed =
    captionsStatus === "available" || captionsStatus === "unknown";
  // The picker's state saved before the trip to the clip editor, if this dialog is the way
  // back. Consumed once into state, then cleared so a later open starts fresh.
  const [draft] = useState(() => highlightsDraft(jobId));
  useEffect(() => {
    if (draft !== null) clearHighlightsDraft(jobId);
  }, [draft, jobId]);
  // Store only in-dialog edits so trims arriving asynchronously from remembered exports
  // apply automatically until the user edits that row in the picker.
  const [overrides, setOverrides] = useState<Record<string, Partial<Trim>>>(
    () =>
      draft === null
        ? {}
        : Object.fromEntries(
            candidates.map((candidate) => [
              candidate.candidate_id,
              { checked: draft.picked.includes(candidate.candidate_id) },
            ]),
          ),
  );
  // Coming back from the editor, its saved trims win over any trims passed in earlier; a
  // candidate the editor reset (no saved trim, reset marker set) falls back to its own bounds.
  const effectiveInitialTrims = (() => {
    if (draft === null) return initialTrims ?? rememberedTrims(jobId);
    const remembered = rememberedTrims(jobId);
    const merged: Record<string, SavedTrim> = {};
    for (const candidate of candidates) {
      const id = candidate.candidate_id;
      const saved = remembered[id];
      if (saved) {
        merged[id] = saved;
      } else if (
        !isTrimReset(jobId, id) &&
        initialTrims !== undefined &&
        id in initialTrims
      ) {
        merged[id] = initialTrims[id];
      }
    }
    return merged;
  })();
  // Ticked at first: the best moments that fit in one video, as the automatic video picks them.
  const [fitting] = useState(() =>
    fittingMoments(candidates, (candidate) =>
      initialTrimFor(
        candidate,
        effectiveInitialTrims[candidate.candidate_id],
        segmentBoundsFor(exportBounds?.[candidate.candidate_id], vodDurationS),
      ),
    ),
  );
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
      return [
        candidate.candidate_id,
        { ...base, checked: fitting.has(candidate.candidate_id), ...override },
      ];
    }),
  );
  const [order, setOrder] = useState<Order>(
    () => draft?.order ?? "chronological",
  );
  // The user's own play order, once they drag a tile or move it with the arrow keys. Its ids
  // cover every candidate, so an unticked moment keeps its place if it is ticked again. Kept
  // as a list: duplicate entries and their positions survive the editor round trip.
  const [customOrder, setCustomOrder] = useState<string[]>(() => [
    ...(draft?.customOrder ?? []),
  ]);
  const [orderAnnouncement, setOrderAnnouncement] = useState("");
  // Until the switch is touched, captions are as the job's automatic renders have them, so the
  // default request is the automatic video's and the server returns it (§ 6.1a, § 7.1).
  const [captionsChoice, setCaptions] = useState<boolean | null>(
    () => draft?.captionsChoice ?? null,
  );
  const captions = captionsChoice ?? automatic?.captions ?? false;
  const captionStyle = automatic?.caption_style ?? null;
  // The caption colours and placement (§ 6.6a): the job's, as its automatic video has them, until
  // the user picks (undefined follows the job's), so the default request still matches that video.
  const [optionsChoice, setOptionsChoice] = useState<
    CaptionOptions | null | undefined
  >(() => (draft?.optionsSet ? draft.optionsChoice : undefined));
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
  // nothing else has started. A render the page already follows (the dialog reopened) is shown
  // as it is, with no search.
  const lookedFor = useRef(control.render.phase !== "idle");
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
  // Coming back from the clip editor always shows the picks being edited, not an earlier video.
  const [view, setView] = useState<View>(() =>
    draft !== null
      ? "picking"
      : control.render.phase !== "idle"
        ? "render"
        : lookKey !== null
          ? "looking"
          : "picking",
  );
  if (view === "looking" && lookKey === null) {
    setView("picking");
  }

  function filenameFor(video: HighlightsVideo): string {
    return (
      video.filename ??
      buildHighlightsFilename({
        channel: channelName ?? null,
        createdAt: vodCreatedAt ?? null,
        fallbackId: videoId,
      })
    );
  }

  const stage: Stage =
    view === "looking"
      ? { kind: "looking" }
      : view === "picking" || control.render.phase === "idle"
        ? { kind: "picking" }
        : renderStage(control.render, filenameFor);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const downloadRef = useRef<HTMLAnchorElement | null>(null);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const previousStage = useRef<Stage["kind"]>(stage.kind);

  // Each stage replaces the controls of the one before, so the focused control (say the
  // "Make highlights video" button) disappears. Move focus to the new stage's main control,
  // or to the dialog body, so keyboard users stay inside the dialog. A layout effect, so focus
  // moves in the same commit that removes the old control and never drops to <body> between.
  // Escape and focus trapping live in the shared Dialog.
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

  /** Start or pick up a render with `first` (`highlightsId` when it's known), and show it. */
  function follow(
    first: () => Promise<HighlightsVideo>,
    request: CreateHighlightsRequest | null,
    highlightsId: string | null = null,
  ) {
    if (control.isBusy()) return;
    setView("render");
    control.follow(first, request, highlightsId);
  }

  /** Ask for `request`, by default the picker's moments, order and captions. */
  function make(request: CreateHighlightsRequest = pickedRequest()) {
    follow(
      async () => (await getApiClient().createHighlights(request)).highlights,
      request,
    );
  }

  /**
   * Save the picked moments' trims, any trim moved here and the picker's draft, then open the
   * clip editor on the picked moments in play order. The draft keeps its lists as ordered lists
   * (duplicates and positions included) so the picker comes back exactly as it was.
   */
  function editPickedClips() {
    const picked = sequence.map((item) => item.candidate_id);
    if (picked.length === 0) return;
    for (const candidate of candidates) {
      const trim = trims[candidate.candidate_id];
      const own = overrides[candidate.candidate_id];
      const moved = own?.start_s !== undefined || own?.end_s !== undefined;
      if (!trim.checked && !moved) continue;
      if (
        Math.abs(trim.start_s - candidate.start_s) <= 1e-6 &&
        Math.abs(trim.end_s - candidate.end_s) <= 1e-6
      ) {
        clearRememberedTrim(jobId, candidate.candidate_id, {
          recordReset: true,
        });
      } else {
        rememberTrim(jobId, candidate.candidate_id, {
          start_s: trim.start_s,
          end_s: trim.end_s,
        });
      }
    }
    rememberHighlightsDraft(jobId, {
      picked,
      order,
      customOrder: [...customOrder],
      captionsChoice,
      optionsSet: optionsChoice !== undefined,
      optionsChoice: optionsChoice === undefined ? null : optionsChoice,
    });
    markHighlightsEditing(jobId);
    onClose();
    router.push(highlightsEditHref(jobId, picked[0], picked));
  }

  function pickedRequest(): CreateHighlightsRequest {
    const captioned = captionsAllowed ? captions : false;
    return {
      job_id: jobId,
      // In the order the video will play them; with `custom` the server keeps it as sent.
      segments: sequence.map((item) => ({
        candidate_id: item.candidate_id,
        start_s: trims[item.candidate_id].start_s,
        end_s: trims[item.candidate_id].end_s,
      })),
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
      setCustomOrder(
        request.order === "custom"
          ? (request.segments ?? []).map((segment) => segment.candidate_id)
          : [],
      );
      setCaptions(request.captions ?? false);
      if (request.captions)
        setOptionsChoice(normalizedCaptionOptions(request.caption_options));
    }
    setView("picking");
  }

  /**
   * Try again with a failed render's own request. It is known when the dialog made the render;
   * a render picked up by ID can recover it from the record once the server answers again, so
   * Try again never falls back to the picker's defaults. With neither, start over in the picker.
   */
  function retryFailed(
    request: CreateHighlightsRequest | null,
    highlightsId: string | null,
  ) {
    if (request !== null) {
      make(request);
      return;
    }
    if (highlightsId === null) {
      setView("picking");
      return;
    }
    follow(
      async () => {
        const client = getApiClient();
        const video = await client.getHighlights(highlightsId);
        if (video.state !== "failed") return video;
        // The record knows what failed: retry that same request (its own request may itself
        // fail to start, which keeps the ID so Try again can recover it again).
        return (await client.createHighlights(requestOf(video))).highlights;
      },
      null,
      highlightsId,
    );
  }

  /** Adjust a failed render's moments, recovering its request from the record by ID if needed. */
  async function adjustFailed(
    request: CreateHighlightsRequest | null,
    highlightsId: string | null,
  ) {
    if (request !== null) {
      adjust(request);
      return;
    }
    if (highlightsId === null) {
      setView("picking");
      return;
    }
    try {
      const video = await getApiClient().getHighlights(highlightsId);
      if (video.state === "failed") {
        adjust(requestOf(video));
      } else {
        follow(async () => video, requestOf(video), highlightsId);
      }
    } catch {
      // Still unreachable: stay on the failure, where Try again can recover it once it answers.
    }
  }

  // Picks up the found video with the latest `follow`, without making the search an effect of
  // every render. A waiting automatic video is asked for again (`promote`), which moves it up
  // the render queue (§ 6.1a).
  const showFound = useEffectEvent(
    (video: HighlightsVideo, promote: CreateHighlightsRequest | null) => {
      follow(
        async () =>
          video.state === "queued" && promote !== null
            ? (await getApiClient().createHighlights(promote)).highlights
            : video,
        promote ?? requestOf(video),
        // Asking again for a waiting automatic video hands back this same one (§ 6.1a).
        video.highlights_id,
      );
    },
  );
  const busy = useEffectEvent(() => control.isBusy());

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
            if (!busy()) showFound(video, null);
            return;
          }
        }
        const found =
          automaticVideo ?? (findLatest && request === null ? newest : null);
        if (found !== null) {
          lookedFor.current = true;
          if (!busy())
            showFound(found, found === automaticVideo ? request : null);
          return;
        }
      } catch {
        // Not found, or the server didn't answer: the user can make it as usual.
        if (cancelled) return;
      }
      lookedFor.current = true;
      setView((current) => (current === "looking" ? "picking" : current));
    })();
    return () => {
      cancelled = true;
    };
  }, [lookKey, jobId, findLatest]);

  const sequence = sequenceFor(candidates, trims, order, customOrder);

  /** Every candidate's id in the shown order first, then the rest, to start a custom order. */
  function seedCustomOrder(from: Order): string[] {
    const ordered = sequenceFor(candidates, trims, from).map(
      (item) => item.candidate_id,
    );
    const placed = new Set(ordered);
    return [
      ...ordered,
      ...candidates
        .filter((candidate) => !placed.has(candidate.candidate_id))
        .map((candidate) => candidate.candidate_id),
    ];
  }

  /**
   * Move the entry at `fromIndex` to `toIndex` among the ticked moments (custom orders can
   * repeat a candidate, so entries are positions in the play order, not candidate IDs),
   * switching to Custom order. Returns whether the play order visibly changed.
   */
  function moveMoment(fromIndex: number, toIndex: number): boolean {
    const current = sequence.map((item) => item.candidate_id);
    if (fromIndex < 0 || fromIndex >= current.length) return false;
    const target = Math.min(current.length - 1, Math.max(0, toIndex));
    if (target === fromIndex) return false;
    const base =
      order === "custom" && customOrder.length > 0
        ? [...customOrder]
        : seedCustomOrder(order);
    const known = new Set(base);
    for (const candidate of candidates) {
      if (!known.has(candidate.candidate_id)) {
        base.push(candidate.candidate_id);
      }
    }
    const movedId = current[fromIndex];
    if (movedId === undefined) return false;
    const nextTicked = [...current];
    nextTicked.splice(fromIndex, 1);
    nextTicked.splice(target, 0, movedId);
    const ticked = new Set(current);
    let nextIndex = 0;
    const nextOrder = base.map((id) =>
      ticked.has(id) ? (nextTicked[nextIndex++] ?? id) : id,
    );
    // Swapping two identical repeated pieces leaves the visible order unchanged: nothing moved.
    if (
      order === "custom" &&
      nextOrder.length === base.length &&
      nextOrder.every((id, index) => id === base[index])
    ) {
      return false;
    }
    setCustomOrder(nextOrder);
    if (order !== "custom") setOrder("custom");
    const rank = sequence[fromIndex]?.rank;
    if (rank !== undefined) {
      setOrderAnnouncement(
        `Moved moment #${rank} to ${ordinal(target + 1)} place.`,
      );
    }
    return true;
  }

  const orderOptions: readonly { value: Order; label: string }[] =
    order === "custom"
      ? [...STREAM_ORDER_OPTIONS, CUSTOM_ORDER_OPTION]
      : STREAM_ORDER_OPTIONS;
  const overBudget = !invalidSegment && totalS > MAX_TOTAL_S;
  const canMake =
    segments.length > 0 &&
    totalS <= MAX_TOTAL_S &&
    invalidSegment === undefined &&
    !sourceGone;
  const tickedCount = segments.length;

  // One status line under the title while the video is made. Picking explains itself behind
  // (i) tips, and a finished video says so once, beside its player.
  const status =
    stage.kind === "making" && stage.highlights?.state === "queued"
      ? "Queued. It starts on its own when the renders ahead of it finish."
      : stage.kind === "making" && stage.highlights?.state === "running"
        ? "Rendering your highlights video."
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
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-4 focus:outline-none sm:px-6 sm:py-5"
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
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <div className="flex items-center gap-1.5">
                  <SegmentedToggle
                    label="Order"
                    size="sm"
                    options={orderOptions}
                    value={order}
                    onChange={(next) => {
                      setOrder(next);
                      if (next !== "custom") setCustomOrder([]);
                    }}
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

              <SequencePreview sequence={sequence} onMove={moveMoment} />
              <p role="status" className="sr-only">
                {orderAnnouncement}
              </p>
            </section>

            {/* Named by "Moments" alone, not the (i) button's label too. One flat list: rows
                split by hairlines, no box around them (the dialog is the only card). */}
            <fieldset
              aria-labelledby="highlights-moments"
              className="flex min-w-0 flex-col"
            >
              <legend className="mb-1 flex w-full items-center gap-1 text-sm font-medium text-ink-primary">
                <span id="highlights-moments">Moments</span>
                <InfoTip label="About the moments">
                  Untick a moment to leave it out, or edit its start and end
                  (h:mm:ss, m:ss or seconds) to trim it.
                </InfoTip>
                <span className="ml-auto text-sm font-normal text-ink-tertiary tabular-nums">
                  {tickedCount} of {candidates.length} ticked
                </span>
              </legend>
              <ul
                role="list"
                className="flex flex-col divide-y divide-border-subtle"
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
                  const setTrim = (change: Partial<Trim>) =>
                    setOverrides((current) => ({
                      ...current,
                      [candidate.candidate_id]: {
                        ...current[candidate.candidate_id],
                        ...change,
                      },
                    }));
                  return (
                    <li
                      key={candidate.candidate_id}
                      data-testid="highlights-moment"
                      className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 py-2.5 sm:grid-cols-[auto_auto_minmax(0,1fr)_auto]"
                    >
                      <input
                        type="checkbox"
                        checked={trim.checked}
                        onChange={(event) =>
                          setTrim({ checked: event.target.checked })
                        }
                        aria-label={`Include moment at ${formatTime(trim.start_s)}`}
                        className="size-4 cursor-pointer accent-[var(--accent)]"
                      />
                      <MomentThumb
                        rank={candidate.rank}
                        lengthS={trim.end_s - trim.start_s}
                        endS={trim.end_s}
                        dimmed={!trim.checked}
                      >
                        {thumbnails?.[candidate.candidate_id]}
                      </MomentThumb>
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
                      {/* On a phone the trims take a second line, under the title. */}
                      <div className="col-span-2 col-start-2 flex items-center gap-1.5 sm:col-span-1 sm:col-start-auto">
                        <TimeField
                          label={`Start of moment #${candidate.rank}`}
                          valueS={trim.start_s}
                          disabled={!trim.checked}
                          invalid={
                            trim.checked &&
                            (trim.start_s < segBounds.minStartS ||
                              trim.start_s >= trim.end_s)
                          }
                          onCommit={(seconds) => setTrim({ start_s: seconds })}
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
                          onCommit={(seconds) => setTrim({ end_s: seconds })}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </fieldset>

            <div className="flex flex-col gap-3 border-t border-border-subtle pt-4">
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
                  positionDraggable
                  unsupported={!optionsSupported}
                />
              )}
            </div>
          </>
        )}

        {stage.kind === "making" && (
          <HighlightsProgressPanel
            highlights={stage.highlights}
            keepsGoing={heldRender !== undefined}
          />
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
                  onClick={() =>
                    stage.request === null && stage.highlightsId === null
                      ? setView("picking")
                      : retryFailed(stage.request, stage.highlightsId)
                  }
                >
                  {stage.request === null && stage.highlightsId === null
                    ? "Start over"
                    : "Try again"}
                </Button>
              }
              secondaryAction={
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    void adjustFailed(stage.request, stage.highlightsId)
                  }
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
            <p
              aria-live="polite"
              className="flex items-center gap-2 text-sm text-ink-secondary"
            >
              <CheckIcon className="size-4 text-status-done" />
              The highlights video is ready ({formatTime(stage.duration_s)}
              {stage.captioned ? " · captioned" : ""}).
            </p>
          </section>
        )}
      </div>

      {stage.kind === "picking" && (
        <div className="flex flex-col gap-3 border-t border-border-subtle px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={editPickedClips}
              disabled={segments.length === 0}
            >
              <EditIcon />
              Edit clips
            </Button>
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
          </div>
          <Button
            onClick={() => make()}
            disabled={!canMake}
            className="w-full sm:w-auto"
          >
            Make highlights video
          </Button>
        </div>
      )}

      {stage.kind === "done" && (
        // The finished video's actions, in the same footer the picker's button uses.
        <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle px-4 py-3 sm:justify-end sm:px-6 sm:py-4">
          <Button variant="ghost" onClick={() => setView("picking")}>
            Make a different one
          </Button>
          <ShareMenu
            fileUrl={stage.download}
            filename={stage.filename}
            title="Stream highlights"
            channel={channelName}
            videoId={videoId}
            subject="the highlights video"
          />
          <a
            href={stage.download}
            download={stage.filename}
            ref={downloadRef}
            // First and full width on a phone, last (the primary, on the right) from `sm`.
            className={buttonClasses({
              size: "md",
              className: "max-sm:order-first max-sm:w-full",
            })}
          >
            <DownloadIcon />
            Download
          </a>
        </div>
      )}
    </Dialog>
  );
}

/**
 * A moment's 16:9 thumbnail with its rank in the top corner and its length in the bottom one.
 * `children` is the picture; without one, a plain frame.
 */
function MomentThumb({
  rank,
  lengthS,
  endS,
  dimmed,
  children,
}: {
  rank: number;
  lengthS: number;
  endS: number;
  dimmed: boolean;
  children?: ReactNode;
}) {
  return (
    <div
      className={`relative aspect-video w-20 shrink-0 overflow-hidden rounded-control bg-[radial-gradient(90%_60%_at_50%_35%,var(--surface-elevated),var(--surface-media))] transition-opacity sm:w-24 ${
        dimmed ? "opacity-45 grayscale" : ""
      }`}
    >
      {children}
      <MediaChip className="absolute top-1 left-1">#{rank}</MediaChip>
      <span
        className="absolute right-1 bottom-1"
        title={`Ends at ${formatTime(endS)} in the stream`}
      >
        <MediaChip>
          <span className="sr-only">Length</span>{" "}
          {formatTime(Math.max(0, Number.isFinite(lengthS) ? lengthS : 0))}
        </MediaChip>
      </span>
    </div>
  );
}

const STREAM_ORDER_OPTIONS = [
  { value: "chronological", label: "Stream order" },
  { value: "rank", label: "Best first" },
] as const;
const CUSTOM_ORDER_OPTION = { value: "custom", label: "Custom" } as const;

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
 * time, best first by rank, and custom follows `customOrder` (any moment it doesn't name yet
 * comes after those in stream order). Durations are clamped at zero so a half-typed trim never
 * draws a negative block.
 */
export function sequenceFor(
  candidates: Candidate[],
  trims: Record<string, { checked: boolean; start_s: number; end_s: number }>,
  order: Order,
  customOrder: readonly string[] = [],
): { candidate_id: string; rank: number; duration_s: number }[] {
  const ticked = candidates.filter((c) => trims[c.candidate_id]?.checked);
  // As the renderer orders them (§ 7.1): by start, then end, then rank.
  const inStreamOrder = (a: Candidate, b: Candidate) => {
    const [first, second] = [trims[a.candidate_id], trims[b.candidate_id]];
    return (
      first.start_s - second.start_s ||
      first.end_s - second.end_s ||
      a.rank - b.rank
    );
  };
  let sorted: Candidate[];
  if (order === "rank") {
    sorted = [...ticked].sort((a, b) => a.rank - b.rank);
  } else if (order === "custom") {
    const byId = new Map(
      candidates.map((candidate) => [candidate.candidate_id, candidate]),
    );
    // Every occurrence in `customOrder` is its own play-order entry, so repeated moments
    // (allowed by the contract) keep each entry in order.
    const placed: Candidate[] = [];
    const named = new Set<string>();
    for (const id of customOrder) {
      named.add(id);
      const candidate = byId.get(id);
      if (candidate && trims[id]?.checked) placed.push(candidate);
    }
    const unplaced = ticked
      .filter((candidate) => !named.has(candidate.candidate_id))
      .sort(inStreamOrder);
    sorted = [...placed, ...unplaced];
  } else {
    sorted = [...ticked].sort(inStreamOrder);
  }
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

/**
 * The finished video as a strip: one block per moment, as wide as it is long. With `onMove`
 * each tile is a drag handle (drag left/right) and a focusable control: the left and right
 * arrow keys move it one place, and focus stays on the moved tile.
 */
function SequencePreview({
  sequence,
  onMove,
}: {
  sequence: { candidate_id: string; rank: number; duration_s: number }[];
  /** Move an entry in the play order (by position, so repeated pieces move individually). */
  onMove?: (fromIndex: number, toIndex: number) => boolean;
}) {
  const hintId = useId();
  const keysId = useId();
  const [fadeRef, fadeStyle] = useEdgeFade<HTMLOListElement>();
  const scrolls = fadeStyle !== undefined;
  const touch = useMediaQuery("(pointer: coarse)");
  const tileRefs = useRef<(HTMLLIElement | null)[]>([]);
  const pendingFocus = useRef<number | null>(null);
  const drag = useRef<{
    index: number;
    startX: number;
    moved: boolean;
  } | null>(null);
  // A finger on a strip that scrolls: a swipe scrolls it, and holding a tile picks it up.
  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [heldIndex, setHeldIndex] = useState<number | null>(null);
  const endDrag = useCallback(() => {
    if (hold.current !== null) clearTimeout(hold.current);
    hold.current = null;
    drag.current = null;
    setHeldIndex(null);
  }, []);
  useEffect(() => endDrag, [endDrag]);
  // While a tile is held the finger moves it, so the strip must not scroll away with it. React's
  // own touch listeners are passive and can't say so.
  const listRef = useCallback(
    (list: HTMLOListElement | null) => {
      fadeRef(list);
      if (!list) return;
      const keepStill = (event: TouchEvent) => {
        if (drag.current !== null) event.preventDefault();
      };
      list.addEventListener("touchmove", keepStill, { passive: false });
      return () => {
        list.removeEventListener("touchmove", keepStill);
        fadeRef(null);
      };
    },
    [fadeRef],
  );

  useLayoutEffect(() => {
    if (pendingFocus.current !== null) {
      tileRefs.current[pendingFocus.current]?.focus();
      pendingFocus.current = null;
    }
  }, [sequence]);

  if (sequence.length === 0) {
    return (
      <div className="flex h-12 items-center justify-center rounded-card bg-surface-canvas text-sm text-ink-tertiary max-sm:h-9">
        No moments ticked
      </div>
    );
  }

  /**
   * Where a tile dragged from `from` belongs with the pointer at `clientX`: past every tile whose
   * middle the pointer has crossed. Tiles are as wide as their clips are long, so going by the
   * nearest one instead would swap a short and a long tile back and forth.
   */
  function targetIndexAt(clientX: number, from: number): number {
    const middle = (index: number) => {
      const rect = tileRefs.current[index]?.getBoundingClientRect();
      return rect ? rect.left + rect.width / 2 : null;
    };
    let target = from;
    for (let i = from + 1; i < sequence.length; i += 1) {
      const at = middle(i);
      if (at === null || clientX <= at) break;
      target = i;
    }
    if (target !== from) return target;
    for (let i = from - 1; i >= 0; i -= 1) {
      const at = middle(i);
      if (at === null || clientX >= at) break;
      target = i;
    }
    return target;
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <p aria-hidden="true" className="text-xs text-ink-tertiary">
          Play order
        </p>
        {onMove && (
          <p id={hintId} className="text-xs text-ink-tertiary">
            {scrolls && touch ? "Hold and drag to reorder" : "Drag to reorder"}
          </p>
        )}
      </div>
      {onMove && (
        <span id={keysId} className="sr-only">
          Use the left and right arrow keys to change the order.
        </span>
      )}
      {/* On a phone, and in a block too narrow for them (20 clips), the lengths and the "#" are
          left out, so "10" is never cut off. More than fit scroll. */}
      <ol
        ref={listRef}
        aria-label="Play order"
        style={fadeStyle}
        className="flex h-12 [scrollbar-width:none] gap-[3px] overflow-x-auto overflow-y-hidden rounded-card bg-surface-canvas p-[3px] max-sm:h-9"
        onPointerDown={
          onMove
            ? (event: PointerEvent<HTMLOListElement>) => {
                if (typeof event.button === "number" && event.button !== 0) {
                  return;
                }
                const tile = (
                  event.target as HTMLElement | null
                )?.closest<HTMLLIElement>("li");
                if (!tile) return;
                const index = Array.from(event.currentTarget.children).indexOf(
                  tile,
                );
                if (index < 0) return;
                if (scrolls && event.pointerType === "touch") {
                  endDrag();
                  const startX = event.clientX;
                  hold.current = setTimeout(() => {
                    hold.current = null;
                    drag.current = { index, startX, moved: false };
                    setHeldIndex(index);
                    tile.focus();
                  }, HOLD_MS);
                  return;
                }
                drag.current = { index, startX: event.clientX, moved: false };
                tile.focus();
                if (
                  typeof event.currentTarget.setPointerCapture === "function"
                ) {
                  event.currentTarget.setPointerCapture(event.pointerId);
                }
              }
            : undefined
        }
        onPointerMove={
          onMove
            ? (event: PointerEvent<HTMLOListElement>) => {
                const state = drag.current;
                if (state === null) return; // a swipe: `pointercancel` follows
                if (!state.moved) {
                  if (Math.abs(event.clientX - state.startX) < 4) return;
                  state.moved = true;
                }
                const from = state.index;
                const to = targetIndexAt(event.clientX, from);
                if (to !== from && onMove(from, to)) {
                  state.index = to;
                  setHeldIndex((held) => (held === null ? null : to));
                  // The outline follows the dragged tile, and the strip scrolls to keep it and
                  // its neighbours in view (`scroll-mx`).
                  pendingFocus.current = to;
                }
              }
            : undefined
        }
        onPointerUp={
          onMove
            ? (event: PointerEvent<HTMLOListElement>) => {
                endDrag();
                if (
                  typeof event.currentTarget.releasePointerCapture ===
                    "function" &&
                  event.currentTarget.hasPointerCapture?.(event.pointerId)
                ) {
                  event.currentTarget.releasePointerCapture(event.pointerId);
                }
              }
            : undefined
        }
        onPointerCancel={onMove ? endDrag : undefined}
      >
        {sequence.map((item, index) => (
          <li
            key={index}
            ref={(node) => {
              tileRefs.current[index] = node;
            }}
            tabIndex={onMove ? 0 : undefined}
            aria-label={`${ordinal(index + 1)}: moment #${item.rank}, ${formatTime(item.duration_s)}`}
            aria-describedby={onMove ? `${hintId} ${keysId}` : undefined}
            style={{ flexGrow: Math.max(item.duration_s, 1) }}
            onKeyDown={
              onMove
                ? (event: KeyboardEvent<HTMLLIElement>) => {
                    if (
                      event.key !== "ArrowLeft" &&
                      event.key !== "ArrowRight"
                    ) {
                      return;
                    }
                    event.preventDefault();
                    const to = index + (event.key === "ArrowLeft" ? -1 : 1);
                    if (to < 0 || to >= sequence.length) return;
                    if (onMove(index, to)) pendingFocus.current = to;
                  }
                : undefined
            }
            className={`@container min-w-7 basis-0 scroll-mx-10 overflow-hidden rounded-[0.4375rem] border border-accent/60 text-ink-primary ${
              index % 2 === 0 ? "bg-accent/30" : "bg-accent/20"
            } ${
              onMove
                ? `cursor-grab select-none active:cursor-grabbing ${scrolls ? "touch-manipulation" : "touch-pan-y"} ${FOCUS_RING}`
                : ""
            } ${heldIndex === index ? "border-ink-primary bg-accent/60" : ""}`}
          >
            <div className="flex h-full flex-col justify-between px-1.5 py-1 max-sm:items-center max-sm:justify-center max-sm:px-0.5 @max-[2.5rem]:items-center @max-[2.5rem]:justify-center @max-[2.5rem]:px-0.5">
              <span className="text-2xs leading-4 font-bold tabular-nums">
                <span className="max-sm:hidden @max-[2.5rem]:hidden">#</span>
                {item.rank}
              </span>
              <span className="truncate text-2xs leading-3 text-ink-secondary tabular-nums max-sm:hidden @max-[2.5rem]:hidden">
                {formatTime(item.duration_s)}
              </span>
            </div>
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
