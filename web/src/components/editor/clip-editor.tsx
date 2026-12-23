"use client";

// The clip editor workspace (#31, #271, #272; api-contract.md § 5-6): a 9:16 preview of the
// export laid out per layout, crop boxes over the whole source frame, layout and caption pickers,
// the timeline with the trim handles, and Export with its progress, download and share.

import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { MainContent } from "@/components/shell/main-content";
import { ShareMenu } from "@/components/share-menu";
import {
  Button,
  ButtonLink,
  FOCUS_RING,
  buttonClasses,
} from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import {
  CheckCircleIcon,
  DownloadIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import type {
  AnalysisResult,
  Candidate,
  CandidateMedia,
  CaptionLine,
  CaptionOptions,
  CaptionStyle,
  CreateExportRequest,
  Export,
  Framing,
  Health,
  JobOptions,
  Rect,
} from "@/lib/api/types";
import {
  conformRect,
  cropOnPath,
  DEFAULT_FACECAM_FRACTION,
  defaultMainCrop,
  facecamBoxShape,
  framingFace,
  initialFacecam,
  mainBoxShape,
  sameRect,
  shownParts,
  sourceAspect,
  toRequestRect,
  usesFacecam,
  usesMainCrop,
  type SourceSize,
} from "@/lib/crop";
import {
  automaticLayout,
  normalizedCaptionOptions,
  sameCaptionOptions,
} from "@/lib/automatic-outputs";
import { buildClipFilename } from "@/lib/filenames";
import {
  highlightsEditHref,
  highlightsReturnHref,
  pickedClipsFromParam,
} from "@/lib/highlights-edit";
import {
  clearHighlightsEditing,
  clearRememberedTrim,
  rememberExport,
  rememberTrim,
  rememberedTrim,
} from "@/lib/job-state";
import { createPollWaiter, preparingPollDelay, schedulePoll } from "@/lib/poll";
import {
  SETUP_LAYOUTS,
  serverCapabilities,
  supportedCaptionStyle,
  type SetupLayout,
} from "@/lib/profiles";
import { reasonFor, signalDetailsFor, titleFor } from "@/lib/reason";
import { isSampleBlocked, isSampleMode } from "@/lib/sample-mode";
import {
  clipContextOf,
  displayScores,
  SCORE_TEXT,
  scoreTone,
} from "@/lib/score";
import {
  trimError,
  unavailableReasonLabel,
  type TrimBounds,
  type TrimInterval,
} from "@/lib/trim";
import { PHONE_QUERY, useMediaQuery } from "@/lib/use-media-query";

import { CropFrame, type CropBoxSpec } from "./crop-frame";
import {
  CaptionsMenu,
  CaptionsPanelContent,
  CropToggle,
  LayoutMenu,
  LayoutPanelContent,
  ToolPanel,
  ToolStrip,
  type ToolPanelId,
} from "./editor-controls";
import { EditorCanvas } from "./editor-canvas";
import { EditorTopBar } from "./editor-top-bar";
import { ExportButton } from "./export-button";
import { playQuietly } from "./follower-video";
import { ClipTimeline } from "./timeline/clip-timeline";

const FIRST_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 10_000;
const GIVE_UP_AFTER_MS = 60_000;
const HEALTH_TIMEOUT_MS = 3000;
/** How long a trim rests before its framing is asked for: a drag changes it many times. */
const TRIM_SETTLED_MS = 600;

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; result: AnalysisResult; candidate: Candidate }
  | {
      kind: "problem";
      title: string;
      message: string;
      retry?: boolean;
      /** The job itself is gone, so "Back to results" would lead to another dead end. */
      jobMissing?: boolean;
    };

type RenderState =
  | { kind: "idle" }
  | { kind: "active"; export: Export }
  | { kind: "done"; export: Export; url: string }
  | {
      kind: "failed";
      message: string;
      /** The server couldn't be reached (the standard copy), not a failed render. */
      unreachable?: boolean;
    };

type CaptionsStatus = "checking" | "available" | "unavailable" | "unknown";

/** The clip's own caption lines (§ 6.9), as far as the editor knows them. */
type ClipCaptionsState =
  | { status: "loading" }
  | { status: "preparing" }
  | { status: "none" }
  | { status: "ready"; lines: CaptionLine[] };

/** Where the facecam and the source frame come from (§ 6.7). */
export type FramingState =
  | { status: "loading" }
  | { status: "preparing"; message: string | null }
  | { status: "ready"; framing: Framing }
  | { status: "unavailable"; framing: Framing | null };

/**
 * The panel a preview message (loading, unavailable) sits in over the canvas: dark, so the
 * message reads over the caption sample, and only as big as the message.
 */
const OVERLAY_PANEL =
  "flex max-w-full flex-col items-center gap-3 rounded-card bg-black/80 px-4 py-4 backdrop-blur-sm";

/** Where a pointer press keeps crop mode open: the crop tools, menus, panels and timeline. */
const CROP_KEEP = [
  "[data-crop-keep]",
  '[data-testid="crop-frame"]',
  '[data-testid="editor-canvas"]',
  '[data-testid="editor-timeline"]',
  '[role="menu"]',
  '[role="dialog"]',
  '[role="tooltip"]',
  '[aria-label="Editor tools"]',
].join(", ");

/** Where Escape belongs to something else (a menu or dialog), not to crop mode. */
const CROP_ESCAPE_IGNORED = '[role="menu"], [role="dialog"]';

/** The main box's name in each layout. */
const MAIN_BOX_LABEL: Record<SetupLayout, string> = {
  center_crop: "Frame",
  // Often a video or the stream itself, not a game.
  stacked: "Content",
  screenshare: "Screen",
  fit: "Frame",
};

/** A quiet line saying where the facecam box started (`Framing.facecam_source`). */
export function facecamNote(framing: FramingState): string {
  if (framing.status !== "ready") {
    return "The facecam box starts in the bottom-left corner: move it onto the webcam.";
  }
  if (framing.framing.facecam === null) {
    return "No facecam was found, so its box starts in the bottom-left corner.";
  }
  const start = (() => {
    switch (framing.framing.facecam_source) {
      case "detected":
        return "The facecam box starts where the facecam was detected.";
      case "estimated":
        return "The facecam box starts around the streamer's face.";
      case "preset":
        return "The facecam box starts at the channel's preset.";
      case "configured":
        return "The facecam box starts at the configured region.";
      default:
        return "The facecam box starts at the server's framing.";
    }
  })();
  // The facecam the server remembers for the stream or the channel (§ 6.2, #313), and a clip
  // Split facecam frames part by part as the camera changes (`parts`).
  const remembered = framing.framing.facecam_remembered;
  const memory =
    remembered === "vod"
      ? " It's where this stream's facecam usually sits."
      : remembered === "channel"
        ? " It's where this channel's facecam sat in earlier streams."
        : "";
  const parts = framing.framing.parts?.length ?? 0;
  const split =
    parts > 1
      ? ` Split facecam frames this clip in ${parts} parts, as the camera changes.`
      : "";
  return start + memory + split;
}

/** The top bar's title before the clip loads, or when it can't be opened. */
function EditorHeading() {
  return (
    <span className="text-base font-semibold tracking-tight sm:text-title">
      Edit clip
    </span>
  );
}

function isSetupLayout(value: string | null | undefined): value is SetupLayout {
  return (SETUP_LAYOUTS as readonly string[]).includes(value ?? "");
}

export function ClipEditor() {
  const { jobId, candidateId } = useParams<{
    jobId: string;
    candidateId: string;
  }>();
  const searchParams = useSearchParams();
  // Opened from the highlights dialog's pencil: the picked moments (in play order, duplicates
  // and positions kept) switch inside this editor, and Back returns to the highlights picker.
  // A highlights video plays the stream's own frame with its own captions, so all there is to do
  // here is trim: the layout, crop, caption and export tools stay out.
  const highlightsMode = searchParams.get("from") === "highlights";
  const pickedIds = highlightsMode
    ? pickedClipsFromParam(searchParams.get("clips"))
    : [];
  const backHref = highlightsMode
    ? highlightsReturnHref(jobId)
    : `/jobs/${encodeURIComponent(jobId)}/results?clip=${encodeURIComponent(candidateId)}`;
  const backLabel = highlightsMode ? "Back to highlights" : "Back to results";
  // The editor has arrived: the results page may reopen the highlights picker when next shown.
  useEffect(() => {
    if (highlightsMode) clearHighlightsEditing(jobId);
  }, [highlightsMode, jobId]);

  const [loaded, setLoaded] = useState<LoadState>({ kind: "loading" });
  const [media, setMedia] = useState<CandidateMedia | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [framing, setFraming] = useState<FramingState>({ status: "loading" });
  // The framing of the trim it was asked for (`framedOverTrim`).
  const [trimFraming, setTrimFraming] = useState<{
    trim: TrimInterval;
    framing: Framing;
  } | null>(null);
  const [jobOptions, setJobOptions] = useState<JobOptions | null | undefined>(
    undefined,
  );
  const [health, setHealth] = useState<Health | null>(null);
  const [captionsStatus, setCaptionsStatus] =
    useState<CaptionsStatus>("checking");

  const [trim, setTrim] = useState<TrimInterval>({ startS: 0, endS: 0 });
  // The user's picks; null follows the defaults (the job's options, the framing, the server).
  const [layoutChoice, setLayoutChoice] = useState<SetupLayout | null>(null);
  const [captionsChoice, setCaptionsChoice] = useState<boolean | null>(null);
  const [styleChoice, setStyleChoice] = useState<CaptionStyle | null>(null);
  // Caption colours and placement (§ 6.6a); undefined follows the job's.
  const [optionsChoice, setOptionsChoice] = useState<
    CaptionOptions | null | undefined
  >(undefined);
  // Boxes the user moved: the main box per layout (each has its own shape) and the facecam.
  const [mainEdits, setMainEdits] = useState<
    Partial<Record<SetupLayout, Rect>>
  >({});
  const [facecamEdit, setFacecamEdit] = useState<Rect | null>(null);
  const [cropMode, setCropMode] = useState(false);
  const [panel, setPanel] = useState<ToolPanelId | null>(null);

  const [render, setRender] = useState<RenderState>({ kind: "idle" });
  const [videoFailed, setVideoFailed] = useState(false);
  const [mediaRetryCount, setMediaRetryCount] = useState(0);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [retryingPreview, setRetryingPreview] = useState(false);
  const [videoSize, setVideoSize] = useState<SourceSize | null>(null);
  const [lead, setLead] = useState<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playheadS, setPlayheadS] = useState(0);
  // A seek asked for before the preview loaded its metadata, applied once it has.
  const pendingSeekS = useRef<number | null>(null);
  // The words the clip's render burned in (§ 6.9); `none` keeps the labelled sample.
  const [clipCaptions, setClipCaptions] = useState<ClipCaptionsState>({
    status: "loading",
  });

  const phone = useMediaQuery(PHONE_QUERY);
  const trimStatusId = useId();
  const exportHintId = useId();
  const panelId = useId();

  const videoRef = useRef<HTMLVideoElement | null>(null);
  // The tool strip's buttons, so closing a panel returns focus to the one that opened it.
  const toolButtonsRef = useRef<
    Partial<Record<ToolPanelId, HTMLButtonElement | null>>
  >({});
  // Export keeps focus while the clip renders. It hides once the render is done, so focus moves
  // on to the download if Export had it then.
  const exportButtonRef = useRef<HTMLButtonElement | null>(null);
  const downloadRef = useRef<HTMLAnchorElement | null>(null);
  const focusDownloadRef = useRef(false);
  const pollRunRef = useRef(0);
  // The export currently being polled, and one whose polling was cut off when the page was
  // hidden. Showing the page again resumes following it, as `useHighlightsRender` does.
  const activeExportRef = useRef<Export | null>(null);
  const cutOffExportRef = useRef<Export | null>(null);
  // A create request still waiting for POST /exports to answer, remembered when the page is
  // hidden so showing it again sends the same request (§ 9.2) and follows the export it returns.
  const pendingRequestRef = useRef<{
    runId: number;
    request: CreateExportRequest;
  } | null>(null);
  const cutOffRequestRef = useRef<CreateExportRequest | null>(null);
  // The export poll's pending waits, cancelled on unmount or when a newer run starts.
  const [exportPolls] = useState(createPollWaiter);

  const handleVideo = useCallback((video: HTMLVideoElement | null) => {
    videoRef.current = video;
    setLead(video);
  }, []);

  // Which layouts and caption styles the server renders, and whether it can caption at all.
  // Captions stay off while checking, so an export never asks for them prematurely.
  useEffect(() => {
    let cancelled = false;
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled || cancelled) return;
      settled = true;
      setCaptionsStatus("unknown");
    }, HEALTH_TIMEOUT_MS);
    getApiClient()
      .getHealth()
      .then((next) => {
        if (settled || cancelled) return;
        settled = true;
        clearTimeout(timeout);
        setHealth(next);
        setCaptionsStatus(
          next.captions_available !== false ? "available" : "unavailable",
        );
      })
      .catch(() => {
        if (settled || cancelled) return;
        settled = true;
        clearTimeout(timeout);
        setCaptionsStatus("unknown");
      });
    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, []);

  // The job's options (#259): the layout and captions the user picked before the analysis.
  useEffect(() => {
    let cancelled = false;
    getApiClient()
      .getJob(jobId)
      .then((job) => {
        if (!cancelled) setJobOptions(job.options ?? null);
      })
      .catch(() => {
        if (!cancelled) setJobOptions(null);
      });
    return () => {
      cancelled = true;
    };
  }, [jobId]);

  // Load the analysis result and locate this candidate.
  useEffect(() => {
    let cancelled = false;
    getApiClient()
      .getResult(jobId)
      .then((result) => {
        if (cancelled) return;
        setMedia(null);
        setMediaError(null);
        setVideoFailed(false);
        setRetryingPreview(false);
        const candidate = result.candidates.find(
          (item) => item.candidate_id === candidateId,
        );
        if (!candidate) {
          setLoaded({
            kind: "problem",
            title: "Moment not found",
            message: "This moment isn't part of the analysis.",
          });
          return;
        }
        const saved = rememberedTrim(jobId, candidate.candidate_id);
        const fits = saved !== null && saved.end_s <= result.vod.duration_s;
        const initialStart = fits ? saved.start_s : candidate.start_s;
        const initialEnd = fits ? saved.end_s : candidate.end_s;
        setTrim({ startS: initialStart, endS: initialEnd });
        setPlayheadS(initialStart);
        setLoaded({ kind: "ready", result, candidate });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiRequestError) {
          setLoaded({
            kind: "problem",
            title: "Can't open this clip",
            message: error.error.message,
            jobMissing: error.error.code === "job_not_found",
          });
        } else {
          setLoaded({
            kind: "problem",
            title: "Couldn't load the clip",
            message: SERVER_UNREACHABLE_MESSAGE,
            retry: true,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, candidateId, loadAttempt]);

  const readyData = loaded.kind === "ready" ? loaded : null;

  // Fetch candidate media and keep polling while `preview.status` is `preparing` (§ 9.1).
  useEffect(() => {
    if (!readyData) return;
    let cancelled = false;
    let timer: (() => void) | undefined;
    let failingSince: number | null = null;
    let backoff = FIRST_BACKOFF_MS;
    let preparingPolls = 0;
    const client = getApiClient();

    async function pollMedia() {
      try {
        const next = await client.getCandidateMedia(jobId, candidateId);
        if (cancelled) return;
        failingSince = null;
        backoff = FIRST_BACKOFF_MS;
        setRetryingPreview(false);
        setMediaError(null);
        setMedia(next);
        if (next.preview.status === "preparing") {
          timer = schedulePoll(
            pollMedia,
            preparingPollDelay(preparingPolls++, POLL_INTERVAL_MS),
          );
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiRequestError) {
          setRetryingPreview(false);
          setMediaError(error.error.message);
          return;
        }
        failingSince ??= Date.now();
        if (Date.now() - failingSince > GIVE_UP_AFTER_MS) {
          setRetryingPreview(false);
          setMediaError("Can't reach the server to load media details.");
          return;
        }
        timer = schedulePoll(pollMedia, backoff, { backoff: true });
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }

    void pollMedia();
    return () => {
      cancelled = true;
      timer?.();
    };
  }, [readyData, jobId, candidateId, mediaRetryCount]);

  // The source frame and the facecam (§ 6.7), polled while the server is still looking. Without
  // it the boxes start from a guess.
  useEffect(() => {
    if (!readyData) return;
    let cancelled = false;
    let timer: (() => void) | undefined;
    let preparingPolls = 0;
    const client = getApiClient();

    async function pollFraming() {
      try {
        const next = await client.getFraming(jobId, candidateId);
        if (cancelled) return;
        if (next.status === "preparing") {
          setFraming({ status: "preparing", message: next.message });
          timer = schedulePoll(
            pollFraming,
            preparingPollDelay(preparingPolls++, POLL_INTERVAL_MS),
          );
        } else if (
          next.status === "ready" &&
          next.source_width !== null &&
          next.source_height !== null
        ) {
          setFraming({ status: "ready", framing: next });
        } else {
          setFraming({ status: "unavailable", framing: next });
        }
      } catch {
        // Older servers and failures: the editor's own guess is fine.
        if (!cancelled) setFraming({ status: "unavailable", framing: null });
      }
    }

    void pollFraming();
    return () => {
      cancelled = true;
      timer?.();
    };
  }, [readyData, jobId, candidateId]);

  // A clip framed in parts, or whose crop follows the people in it, is planned over its trim, so a
  // new trim is framed again once it settles; until the answer, the clip's own framing shows.
  const framedOverTrim =
    !highlightsMode &&
    framing.status === "ready" &&
    (Boolean(framing.framing.crop_path?.length) ||
      shownParts(framing.framing.parts) !== null);
  const trimmed =
    readyData !== null &&
    (trim.startS !== readyData.candidate.start_s ||
      trim.endS !== readyData.candidate.end_s);
  useEffect(() => {
    if (!framedOverTrim || !trimmed) return;
    let cancelled = false;
    let preparingPolls = 0;
    const client = getApiClient();

    async function pollTrim() {
      try {
        const next = await client.getFraming(jobId, candidateId, {
          start_s: trim.startS,
          end_s: trim.endS,
        });
        if (cancelled) return;
        if (next.status === "preparing") {
          timer = schedulePoll(
            pollTrim,
            preparingPollDelay(preparingPolls++, POLL_INTERVAL_MS),
          );
        } else if (next.status === "ready") {
          setTrimFraming({ trim, framing: next });
        }
      } catch {
        // The clip's own framing is close: only its parts and moves near the ends can differ.
      }
    }

    let timer = schedulePoll(pollTrim, TRIM_SETTLED_MS);
    return () => {
      cancelled = true;
      timer();
    };
  }, [framedOverTrim, trimmed, trim, jobId, candidateId]);

  // Crop mode ends with Done, Escape or a click away from the crop tools; the boxes stay as
  // they were moved either way (they apply as they move). Escape a menu or a tool panel has
  // already handled, and clicks on the tools, menus, the timeline or the boxes keep it open.
  useEffect(() => {
    if (!cropMode) return;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof Element && target.closest(CROP_ESCAPE_IGNORED))
        return;
      setCropMode(false);
    }
    function onPointerDown(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Element) || target.closest(CROP_KEEP)) return;
      setCropMode(false);
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [cropMode]);

  // The clip's own captions (§ 6.9): the lines burned into the newest finished captioned
  // render, fetched again when this editor's export finishes. While the clip's captioned render
  // is still queued or rendering the server says `preparing`, and the editor asks again until
  // the lines arrive (#349). Until then, and if it fails, the canvas shows a labelled sample.
  const doneExportId = render.kind === "done" ? render.export.export_id : null;
  useEffect(() => {
    if (!readyData) return;
    let cancelled = false;
    let timer: (() => void) | undefined;
    const client = getApiClient();

    async function pollCaptions() {
      try {
        const next = await client.getClipCaptions(jobId, candidateId);
        if (cancelled) return;
        if (next?.status === "preparing") {
          setClipCaptions({ status: "preparing" });
          timer = schedulePoll(pollCaptions, POLL_INTERVAL_MS);
        } else if (next?.status === "ready") {
          setClipCaptions({ status: "ready", lines: next.lines });
        } else {
          setClipCaptions({ status: "none" });
        }
      } catch {
        if (!cancelled) setClipCaptions({ status: "none" });
      }
    }

    void pollCaptions();
    return () => {
      cancelled = true;
      timer?.();
    };
  }, [readyData, jobId, candidateId, doneExportId]);

  useEffect(() => {
    if (render.kind !== "done" || !focusDownloadRef.current) return;
    focusDownloadRef.current = false;
    downloadRef.current?.focus();
  }, [render.kind]);

  /**
   * Follow an export the server already returned until it's done or failed. `pollNow` skips
   * the first wait, so resuming after the page was hidden asks the server at once.
   */
  const followExport = useCallback(
    async (runId: number, started: Export, pollNow = false) => {
      const client = getApiClient();
      let current = started;
      let failingSince: number | null = null;
      let backoff = FIRST_BACKOFF_MS;
      let immediate = pollNow;
      while (pollRunRef.current === runId) {
        if (current.state === "done" && current.download_url) {
          activeExportRef.current = null;
          focusDownloadRef.current =
            exportButtonRef.current !== null &&
            document.activeElement === exportButtonRef.current;
          setRender({
            kind: "done",
            export: current,
            url: client.resolveUrl(current.download_url),
          });
          return;
        }
        if (current.state === "failed") {
          activeExportRef.current = null;
          setRender({
            kind: "failed",
            message: current.error?.message ?? "The clip couldn't be rendered.",
          });
          return;
        }
        activeExportRef.current = current;
        setRender({ kind: "active", export: current });
        if (!immediate) {
          // The sample's pretend render (#347) lasts a couple of seconds: poll it often enough
          // for the bar to move.
          await exportPolls.wait(isSampleMode() ? 400 : POLL_INTERVAL_MS);
          if (pollRunRef.current !== runId) return;
        }
        immediate = false;

        try {
          current = await client.getExport(current.export_id);
          failingSince = null;
          backoff = FIRST_BACKOFF_MS;
        } catch (error) {
          if (pollRunRef.current !== runId) return;
          if (error instanceof ApiRequestError) {
            activeExportRef.current = null;
            setRender({ kind: "failed", message: error.error.message });
            return;
          }
          failingSince ??= Date.now();
          if (Date.now() - failingSince > GIVE_UP_AFTER_MS) {
            activeExportRef.current = null;
            setRender({
              kind: "failed",
              message: SERVER_UNREACHABLE_MESSAGE,
              unreachable: true,
            });
            return;
          }
          await exportPolls.wait(backoff, { backoff: true });
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        }
      }
    },
    [exportPolls],
  );

  /**
   * Send `request` to POST /exports and follow the export it returns. The request is kept while
   * the call is in flight, so hiding before it answers can send it again on show (an identical
   * request returns the same export, § 9.2).
   */
  const runExport = useCallback(
    async (runId: number, request: CreateExportRequest) => {
      const client = getApiClient();
      pendingRequestRef.current = { runId, request };
      try {
        const { export: started } = await client.createExport(request);
        if (pendingRequestRef.current?.runId === runId) {
          pendingRequestRef.current = null;
        }
        if (pollRunRef.current !== runId) return;
        rememberExport(request.job_id, request.candidate_id, started.export_id);
        await followExport(runId, started);
      } catch (error) {
        if (pendingRequestRef.current?.runId === runId) {
          pendingRequestRef.current = null;
        }
        if (pollRunRef.current !== runId) return;
        activeExportRef.current = null;
        // Sample mode (#347): the note explaining that exports render on your PC is open; the
        // clip stays as it was, with no failure under the canvas.
        if (isSampleBlocked(error)) return;
        if (error instanceof ApiRequestError) {
          setRender({ kind: "failed", message: error.error.message });
        } else {
          setRender({
            kind: "failed",
            message: SERVER_UNREACHABLE_MESSAGE,
            unreachable: true,
          });
        }
      }
    },
    [followExport],
  );

  // Hiding the page (leaving the editor while Next keeps it mounted) or unmounting stops any
  // export polling. Remember an export still on its way when hidden; showing the page again
  // picks it up, so one that finished meanwhile shows its download instead of staying stuck.
  useEffect(() => {
    const cutOffExport = cutOffExportRef.current;
    const cutOffRequest = cutOffRequestRef.current;
    cutOffExportRef.current = null;
    cutOffRequestRef.current = null;
    if (cutOffExport !== null) {
      const runId = ++pollRunRef.current;
      exportPolls.cancelAll();
      void followExport(runId, cutOffExport, true);
    } else if (cutOffRequest !== null) {
      const runId = ++pollRunRef.current;
      exportPolls.cancelAll();
      void runExport(runId, cutOffRequest);
    }
    return () => {
      if (activeExportRef.current !== null) {
        cutOffExportRef.current = activeExportRef.current;
      } else if (pendingRequestRef.current !== null) {
        cutOffRequestRef.current = pendingRequestRef.current.request;
      }
      activeExportRef.current = null;
      pendingRequestRef.current = null;
      pollRunRef.current += 1;
      exportPolls.cancelAll();
    };
  }, [exportPolls, followExport, runExport]);

  if (loaded.kind === "loading") {
    return (
      <>
        <EditorTopBar
          back={{ href: backHref, label: backLabel }}
          title={<EditorHeading />}
        />
        <MainContent className="flex flex-1 flex-col items-center px-4 py-6">
          <h1 role="status" className="sr-only">
            Loading the clip editor…
          </h1>
          <div
            aria-hidden="true"
            className="aspect-[9/16] h-[min(68svh,560px)] rounded-card bg-surface-media motion-safe:animate-pulse"
          />
        </MainContent>
      </>
    );
  }

  if (loaded.kind === "problem") {
    return (
      <>
        <EditorTopBar
          back={{ href: backHref, label: backLabel }}
          title={<EditorHeading />}
        />
        <MainContent className="flex flex-1 flex-col items-center justify-center px-4">
          {/* The app's error look: an icon, the title, the message and what to do next. */}
          <ErrorState
            heading="h1"
            title={loaded.title}
            message={loaded.message}
            primaryAction={
              loaded.retry ? (
                <Button
                  size="sm"
                  onClick={() => {
                    setLoaded({ kind: "loading" });
                    setLoadAttempt((attempt) => attempt + 1);
                  }}
                >
                  Try again
                </Button>
              ) : loaded.jobMissing ? (
                <ButtonLink href="/library" size="sm">
                  Open the Library
                </ButtonLink>
              ) : undefined
            }
            secondaryAction={
              loaded.jobMissing ? (
                <ButtonLink href="/" variant="secondary" size="sm">
                  Analyze a VOD
                </ButtonLink>
              ) : (
                <ButtonLink href={backHref} variant="secondary" size="sm">
                  Back to results
                </ButtonLink>
              )
            }
          />
        </MainContent>
      </>
    );
  }

  const { result, candidate } = loaded;
  const client = getApiClient();
  const exportInfo = media?.export ?? null;
  const previewInfo = media?.preview ?? null;

  // --- What the server offers ------------------------------------------------------------

  const healthKnown =
    captionsStatus === "available" || captionsStatus === "unavailable";
  const capabilities = serverCapabilities(healthKnown ? health : null);
  const captionsAvailable = captionsStatus !== "unavailable";
  const captionsChecking = captionsStatus === "checking";
  const captionsAllowed =
    captionsStatus === "available" || captionsStatus === "unknown";
  const exportLayouts = exportInfo?.layouts ?? [];
  const layouts = capabilities.layouts.filter((option) =>
    exportLayouts.includes(option),
  );

  // --- The look: layout, captions, boxes -------------------------------------------------

  const framingReady =
    framing.status !== "ready"
      ? null
      : trimmed && trimFraming?.trim === trim
        ? trimFraming.framing
        : framing.framing;
  const framingSettled =
    framing.status === "ready" || framing.status === "unavailable";
  const offered = (option: SetupLayout) =>
    layouts.length === 0 || layouts.includes(option);
  // The editor opens on the clip as it was rendered automatically (§ 6.1a, #268): the job's
  // layout when the clip's export offers it, else Fill. So an untouched export is the automatic
  // export's request and the server returns that render instead of making another. (The
  // framing's `default_layout` would start a facecam clip on Split facecam, a second render.)
  // An automatic `configured_region` clip has no tile here, so it starts on Fill.
  const automatic = automaticLayout(
    jobOptions ?? undefined,
    exportLayouts.length > 0 ? exportLayouts : capabilities.layouts,
  );
  const defaultLayout: SetupLayout =
    isSetupLayout(automatic) && offered(automatic)
      ? automatic
      : offered("center_crop")
        ? "center_crop"
        : (layouts[0] ?? "center_crop");
  const layout: SetupLayout =
    layoutChoice && offered(layoutChoice) ? layoutChoice : defaultLayout;

  const defaultCaptions =
    captionsStatus === "available" ? (jobOptions?.captions ?? true) : false;
  const captions = captionsAllowed && (captionsChoice ?? defaultCaptions);
  const defaultStyle = supportedCaptionStyle(
    jobOptions?.caption_style ?? null,
    capabilities,
  );
  const captionStyle =
    styleChoice && capabilities.captionStyles.includes(styleChoice)
      ? styleChoice
      : defaultStyle;
  // The job's colours and placement, as its automatic renders have them, until the user picks:
  // so an untouched export asks for the automatic render and gets it back (§ 6.1a).
  const defaultCaptionOptions = normalizedCaptionOptions(
    jobOptions?.caption_options,
  );
  const captionOptions =
    optionsChoice === undefined ? defaultCaptionOptions : optionsChoice;

  // Split facecam has no facecam to show in a clip of people talking to a camera: it's one 9:16
  // crop that follows them, framed and moved by hand like Fill's. A facecam box the user placed
  // makes it a split again.
  const followPath =
    !highlightsMode &&
    layout === "stacked" &&
    facecamEdit === null &&
    framingReady?.crop_path?.length
      ? framingReady.crop_path
      : null;
  const paneLayout: SetupLayout = followPath ? "center_crop" : layout;

  const source: SourceSize | null = framingReady
    ? {
        width: framingReady.source_width ?? 0,
        height: framingReady.source_height ?? 0,
      }
    : videoSize;
  const facecamFraction =
    framingReady?.stacked_facecam_fraction ?? DEFAULT_FACECAM_FRACTION;
  const startingFacecam = initialFacecam(framingReady?.facecam, source);
  const facecamShape = facecamBoxShape(source);
  const startingFacecamCrop: Rect | null = usesFacecam(paneLayout)
    ? conformRect(startingFacecam, facecamShape)
    : null;
  const facecamCrop: Rect | null =
    usesFacecam(paneLayout) && facecamEdit !== null
      ? conformRect(facecamEdit, facecamShape)
      : startingFacecamCrop;
  const facecamMoved =
    facecamEdit !== null &&
    facecamCrop !== null &&
    !sameRect(facecamCrop, startingFacecamCrop);
  // Whether the clip shows a facecam pane at all: not when the framing found none (the render
  // falls back) or frames every part without one, unless the user placed the facecam box.
  const facecamInClip =
    usesFacecam(paneLayout) &&
    (facecamEdit !== null ||
      !(
        framingReady !== null &&
        (framingReady.facecam === null ||
          ((framingReady.parts?.length ?? 0) > 0 &&
            !framingReady.parts!.some((part) => part.kind === "facecam")))
      ));
  // An export that leaves the facecam box alone uses the server's facecam, whose pane the server
  // trims around the streamer's face (§ 6.7 `face`); a moved box is shown from its middle.
  const facecamFocus =
    facecamCrop !== null && !facecamMoved ? framingFace(framingReady) : null;
  const mainShape = mainBoxShape(paneLayout, source, facecamFraction);
  const mainEdit = mainEdits[layout];
  // Where the main box is until the user moves it. For Split facecam that's off the facecam box
  // shown, where the server puts its own gameplay pane (`stackedGameplayCrop`).
  const startingMain: Rect | null =
    mainShape === null
      ? null
      : defaultMainCrop(paneLayout, source, facecamFraction, facecamCrop);
  const defaultMain: Rect | null =
    startingMain && followPath
      ? cropOnPath(startingMain, followPath, playheadS)
      : startingMain;
  const mainCrop: Rect | null =
    mainShape !== null && mainEdit
      ? conformRect(mainEdit, mainShape)
      : defaultMain;
  // An export sends only what the user changed. An untouched box leaves the framing to the
  // server (its facecam detection, preset and fallback note, and its own placement of the
  // gameplay pane), and an untouched clip can reuse its automatic export. In Split facecam a
  // moved facecam box also sends the gameplay box as shown. Given only the facecam, the server
  // would place its own gameplay pane around it; sending the shown box pins the render to the
  // canvas.
  const requestFacecamCrop =
    facecamMoved && facecamCrop !== null ? toRequestRect(facecamCrop) : null;
  const requestCrop =
    mainCrop !== null &&
    ((mainEdit !== undefined &&
      (followPath !== null || !sameRect(mainCrop, defaultMain))) ||
      (layout === "stacked" && facecamMoved))
      ? toRequestRect(mainCrop)
      : null;
  const framingEdited =
    Object.keys(mainEdits).length > 0 || facecamEdit !== null;
  // A Split facecam export left to the server's framing is framed part by part as the camera
  // changes (§ 6.2 `parts`); a moved box frames it one way throughout.
  const framedParts =
    layout === "stacked" && requestCrop === null && requestFacecamCrop === null
      ? (framingReady?.parts ?? null)
      : null;
  // A box set by hand is the whole clip's crop, wherever the server would find a facecam.
  const requestLayout: SetupLayout = requestCrop ? paneLayout : layout;
  const cropActive = cropMode && usesMainCrop(layout);

  // --- Media and trim --------------------------------------------------------------------

  const bounds: TrimBounds = {
    minStartS: exportInfo?.min_start_s ?? 0,
    maxEndS: exportInfo?.max_end_s ?? result.vod.duration_s,
    maxDurationS: exportInfo?.max_duration_s ?? 90,
  };

  // `bounds` is only the whole-VOD fallback until export is `available` with real limits: before
  // the first media response, after a failed request, and while export is unavailable (the
  // contract then sends null limits). An edit there could leave, and save to job state, a trim
  // outside the real export limits, so trim edits stay locked and the status line says why.
  const limitsKnown =
    exportInfo?.status === "available" &&
    exportInfo.min_start_s !== null &&
    exportInfo.max_end_s !== null;
  const trimLocked = !limitsKnown;

  const validationError = trimError(trim, bounds);
  const canExport =
    exportInfo?.status === "available" &&
    layouts.includes(layout) &&
    validationError === null &&
    render.kind !== "active";

  const previewPlayable =
    previewInfo?.status === "available" &&
    previewInfo.kind === "video_file" &&
    previewInfo.url !== null &&
    previewInfo.media_start_s !== null &&
    previewInfo.media_end_s !== null;
  const showVideo = previewPlayable && !videoFailed && !retryingPreview;
  const previewUrl =
    showVideo && previewInfo?.url ? client.resolveUrl(previewInfo.url) : null;
  const mediaStartS = previewInfo?.media_start_s ?? 0;
  const mediaEndS = previewInfo?.media_end_s ?? result.vod.duration_s;

  // The preview is on its way: asked for, being prepared, or tried again.
  const previewLoading =
    !showVideo &&
    (retryingPreview ||
      (mediaError === null &&
        (previewInfo?.status === "preparing" || media === null)));

  const canRetryPreview =
    videoFailed ||
    mediaError !== null ||
    previewInfo?.reason === "fetch_failed";
  const isPermanentUnavailable =
    !videoFailed &&
    (previewInfo?.reason === "source_unavailable" ||
      previewInfo?.reason === "local_file_missing");

  const trimModified =
    Math.abs(trim.startS - candidate.start_s) > 1e-6 ||
    Math.abs(trim.endS - candidate.end_s) > 1e-6;
  // Picking the default again isn't a change worth resetting.
  const lookModified =
    layout !== defaultLayout ||
    captions !== (captionsAllowed && defaultCaptions) ||
    (captions && captionStyle !== defaultStyle) ||
    (captions && !sameCaptionOptions(captionOptions, defaultCaptionOptions)) ||
    framingEdited;
  const canReset = (trimModified && !trimLocked) || lookModified;

  const lockMessage =
    exportInfo !== null
      ? canRetryPreview
        ? "Trimming is unavailable while this clip can't be exported. Use Try again on the preview to check again."
        : "Trimming is unavailable while this clip can't be exported."
      : mediaError !== null
        ? "Trimming is unavailable because the media limits couldn't be loaded. Use Try again on the preview to load them."
        : "Loading media limits… Trimming unlocks when they arrive.";

  // --- Actions ---------------------------------------------------------------------------

  function retryPreview() {
    setMediaError(null);
    setVideoFailed(false);
    setRetryingPreview(true);
    setMediaRetryCount((count) => count + 1);
  }

  /** Move the playhead; with a playable preview, inside the preview's media and the video too. */
  function seekToVodTime(vodTimeS: number) {
    const element = videoRef.current;
    if (!element || !previewPlayable) {
      setPlayheadS(vodTimeS);
      return;
    }
    const clamped = Math.min(mediaEndS, Math.max(mediaStartS, vodTimeS));
    // Before its metadata the video can't seek yet, and loading it would start at the trim.
    pendingSeekS.current = element.readyState === 0 ? clamped : null;
    element.currentTime = Math.max(0, clamped - mediaStartS);
    setPlayheadS(clamped);
  }

  /**
   * Sample mode (#347): opening Captions on a silent frame moves the paused preview onto the
   * clip's first spoken line, so a colour picked next shows on real words straight away.
   */
  function showSpokenCaption() {
    if (!isSampleMode() || playing || clipCaptions.status !== "ready") return;
    const lines = clipCaptions.lines;
    if (
      lines.some((line) => line.start_s <= playheadS && playheadS < line.end_s)
    ) {
      return;
    }
    const first = lines.find(
      (line) => line.end_s > trim.startS && line.start_s < trim.endS,
    );
    if (!first) return;
    const start = Math.max(first.start_s, trim.startS);
    const end = Math.min(first.end_s, trim.endS);
    seekToVodTime(start + (end - start) / 2);
  }

  function togglePlay() {
    const element = videoRef.current;
    if (!element || !previewPlayable) return;
    if (!element.paused) {
      element.pause();
      return;
    }
    const at = mediaStartS + element.currentTime;
    if (at < trim.startS - 0.05 || at >= trim.endS - 0.05) {
      seekToVodTime(trim.startS);
    }
    playQuietly(element);
  }

  function handleTimeUpdate(element: HTMLVideoElement) {
    if (!previewPlayable) return;
    const stopAt = Math.max(0, trim.endS - mediaStartS);
    if (!element.paused && element.currentTime >= stopAt) {
      element.pause();
      element.currentTime = stopAt;
    }
    setPlayheadS(mediaStartS + element.currentTime);
  }

  function handlePlayingChange(next: boolean) {
    setPlaying(next);
    // Rest the playhead exactly where playback stopped, not at the last `timeupdate`.
    const element = videoRef.current;
    if (!next && element && previewPlayable) {
      setPlayheadS(mediaStartS + element.currentTime);
    }
  }

  function handleLoadedMetadata(element: HTMLVideoElement) {
    if (element.videoWidth > 0 && element.videoHeight > 0) {
      setVideoSize({ width: element.videoWidth, height: element.videoHeight });
    }
    seekToVodTime(pendingSeekS.current ?? trim.startS);
  }

  function clearStaleRender() {
    // Invalidate any in-flight poll too so an earlier selection's export never publishes under
    // a newer one.
    activeExportRef.current = null;
    cutOffExportRef.current = null;
    pendingRequestRef.current = null;
    cutOffRequestRef.current = null;
    pollRunRef.current += 1;
    exportPolls.cancelAll();
    setRender((current) =>
      current.kind === "idle" ? current : { kind: "idle" },
    );
  }

  function persistTrim(next: TrimInterval) {
    if (
      Math.abs(next.startS - candidate.start_s) <= 1e-6 &&
      Math.abs(next.endS - candidate.end_s) <= 1e-6
    ) {
      clearRememberedTrim(jobId, candidate.candidate_id, { recordReset: true });
    } else {
      rememberTrim(jobId, candidate.candidate_id, {
        start_s: next.startS,
        end_s: next.endS,
      });
    }
  }

  function applyTrim(next: TrimInterval, seekToStart = false) {
    if (next.startS === trim.startS && next.endS === trim.endS) return;
    setTrim(next);
    persistTrim(next);
    clearStaleRender();
    if (seekToStart) seekToVodTime(next.startS);
  }

  /** A trim from the timeline (a handle, a key or I/O), which moves the playhead itself. */
  function trimFromTimeline(next: TrimInterval) {
    if (trimLocked) return;
    applyTrim(next);
  }

  function chooseLayout(next: SetupLayout) {
    if (next === layout) return;
    setLayoutChoice(next);
    if (!usesMainCrop(next)) setCropMode(false);
    clearStaleRender();
  }

  function chooseCaptions(on: boolean, style: CaptionStyle) {
    // Picking what's already shown changes nothing, so a finished export stays.
    if (on === captions && (!on || style === captionStyle)) return;
    setCaptionsChoice(on);
    setStyleChoice(style);
    clearStaleRender();
  }

  function chooseCaptionOptions(next: CaptionOptions | null) {
    if (sameCaptionOptions(next, captionOptions)) return;
    setOptionsChoice(normalizedCaptionOptions(next));
    clearStaleRender();
  }

  function changeBox(id: CropBoxSpec["id"], rect: Rect) {
    if (id === "main") {
      setMainEdits((current) => ({ ...current, [layout]: rect }));
    } else {
      setFacecamEdit(rect);
    }
    clearStaleRender();
  }

  /** Close the open panel (Escape or ✕) and put focus back on its strip button. */
  function closePanel() {
    const opener = panel;
    setPanel(null);
    if (opener) toolButtonsRef.current[opener]?.focus();
  }

  function resetFraming() {
    setMainEdits({});
    setFacecamEdit(null);
    clearStaleRender();
  }

  /** Reset: the clip's own trim, the default layout and captions, the server's framing. */
  function resetAll() {
    if (!trimLocked) {
      applyTrim({ startS: candidate.start_s, endS: candidate.end_s }, true);
    }
    setLayoutChoice(null);
    setCaptionsChoice(null);
    setStyleChoice(null);
    setOptionsChoice(undefined);
    setMainEdits({});
    setFacecamEdit(null);
    setCropMode(false);
    clearStaleRender();
  }

  async function exportClip() {
    if (
      exportInfo?.status !== "available" ||
      !layouts.includes(layout) ||
      trimError(trim, bounds) !== null ||
      render.kind === "active"
    ) {
      return;
    }
    persistTrim(trim);
    const runId = ++pollRunRef.current;
    // A new run makes the previous one's pending wait pointless.
    exportPolls.cancelAll();

    const request: CreateExportRequest = {
      job_id: jobId,
      candidate_id: candidate.candidate_id,
      start_s: trim.startS,
      end_s: trim.endS,
      layout: requestLayout,
      captions,
    };
    if (requestCrop) request.crop = requestCrop;
    if (requestFacecamCrop) request.facecam_crop = requestFacecamCrop;
    if (captions) request.caption_style = captionStyle;
    // Left out when they're the style's own look, as the automatic export asks (§ 6.6a).
    if (captions && captionOptions) request.caption_options = captionOptions;

    await runExport(runId, request);
  }

  // --- Rendering -------------------------------------------------------------------------

  const clipTitle = titleFor(candidate);
  // The moment's fixed-scale score (`lib/score.ts`); none when it has no score.
  const score = displayScores(result.candidates, clipContextOf(result)).get(
    candidate.candidate_id,
  );
  const clipReason = reasonFor(candidate);
  const signalDetails = signalDetailsFor(candidate);
  const downloadFilename =
    (render.kind === "done" ? render.export.filename : null) ??
    buildClipFilename({
      channel: result.vod.broadcaster_display_name,
      createdAt: result.vod.created_at,
      title: candidate.title ?? null,
      rank: candidate.rank,
      startS: trim.startS,
      fallbackId: result.vod.video_id,
    });

  // On a phone the score moves into the (i) and the rank is read out but not shown (the
  // timeline's clip label shows it just below), so the title keeps its room; a long title
  // wraps onto a second line instead of being cut short.
  const title = (
    <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
      <h1 className="flex min-w-0 items-baseline gap-1.5 overflow-hidden text-base font-semibold tracking-tight sm:gap-2 sm:text-title">
        <span className="shrink-0 font-medium text-ink-tertiary tabular-nums max-sm:sr-only">
          #{candidate.rank}
        </span>
        <span
          data-testid="clip-title"
          className="min-w-0 truncate max-sm:line-clamp-2 max-sm:leading-tight max-sm:whitespace-normal"
        >
          {clipTitle}
        </span>
      </h1>
      {score !== undefined && (
        <span
          data-testid="clip-score"
          className={`shrink-0 text-title font-semibold tabular-nums max-sm:hidden ${SCORE_TEXT[scoreTone(score)]}`}
        >
          <span className="sr-only">Score </span>
          {score}
        </span>
      )}
      <InfoTip label="Why this moment">
        <span className="flex flex-col gap-2">
          {score !== undefined && (
            <span
              className={`text-sm font-semibold tabular-nums sm:hidden ${SCORE_TEXT[scoreTone(score)]}`}
            >
              Score {score}
            </span>
          )}
          <span className="text-ink-primary">{clipReason}</span>
          {signalDetails.length > 0 && (
            <dl
              aria-label="Contributing signals"
              className="flex flex-col gap-1.5"
            >
              {signalDetails.map((item, index) => (
                <div key={`${item.kind}-${index}`}>
                  <dt className="text-sm font-medium text-ink-primary">
                    {item.label}
                  </dt>
                  <dd className="text-sm text-pretty text-ink-secondary">
                    {item.detail}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </span>
      </InfoTip>
    </div>
  );

  // Reset can't be undone, so the tooltip says everything it puts back.
  const resetButton = (
    <Tooltip
      content={
        highlightsMode
          ? "Reset trim"
          : "Reset trim, layout, captions and framing"
      }
      side="bottom"
      describe
    >
      <Button
        variant="secondary"
        size="lg"
        onClick={resetAll}
        disabled={!canReset}
        aria-describedby={
          trimLocked && !lookModified ? trimStatusId : undefined
        }
        // A round button on a phone, where the title needs the room.
        className="max-sm:w-10 max-sm:px-0"
      >
        <RefreshIcon className="size-4" />
        <span className="max-sm:sr-only">Reset</span>
      </Button>
    </Tooltip>
  );

  const actions = highlightsMode ? (
    <>
      {resetButton}
      <Link
        href={backHref}
        aria-label={backLabel}
        className={buttonClasses({ size: "lg", className: "max-sm:px-4" })}
      >
        <span className="max-sm:hidden">{backLabel}</span>
        <span className="sm:hidden">Done</span>
      </Link>
    </>
  ) : (
    <>
      {resetButton}
      {/* A finished export's download (the main action now) and Share take Export's place:
          exporting the same clip again would only return the same render. Any change drops
          the render and brings Export back. `data-tour`: the sample tour points here. */}
      <div
        data-tour="editor-export"
        className="flex items-center gap-2 sm:gap-3"
      >
        <ExportButton
          ref={exportButtonRef}
          rendering={render.kind === "active" ? render.export : null}
          disabled={!canExport}
          onExport={() => void exportClip()}
          describedBy={
            exportInfo?.status === "unavailable" ? exportHintId : undefined
          }
          // `hidden!`: the button's own `inline-flex` would win over a plain `hidden`.
          className={render.kind === "done" ? "hidden!" : undefined}
        />
        {render.kind === "done" && (
          <>
            <a
              ref={downloadRef}
              href={render.url}
              download={downloadFilename}
              aria-label="Download clip"
              // The white main action, where Export was; a round button on a phone, where the
              // title needs the room.
              className={buttonClasses({
                size: "lg",
                className:
                  "motion-safe:animate-pop-in max-sm:w-10 max-sm:px-0 sm:min-w-32",
              })}
            >
              <DownloadIcon className="size-4" />
              <span className="max-sm:sr-only">Download</span>
            </a>
            <ShareMenu
              fileUrl={render.url}
              filename={downloadFilename}
              title={clipTitle}
              channel={result.vod.broadcaster_display_name}
              videoId={result.vod.video_id}
              startS={render.export.start_s}
              subject="this clip"
              size="lg"
              align="end"
              trigger={phone ? "icon" : "button"}
              iconVariant="control"
              iconTooltip={false}
            />
          </>
        )}
      </div>
    </>
  );

  // What covers the canvas: the preview loading or unavailable, or the framing still coming.
  let overlay: ReactNode = null;
  if (!showVideo) {
    overlay = previewLoading ? (
      <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-white/80">
        {/* The message in its own panel: the caption sample around it stays visible. */}
        <div className={OVERLAY_PANEL}>
          <span
            className="size-7 rounded-full border-2 border-accent border-t-transparent motion-safe:animate-spin"
            aria-hidden="true"
          />
          <p>
            {retryingPreview
              ? "Trying the video preview again…"
              : (previewInfo?.message ?? "Loading video preview…")}
          </p>
        </div>
      </div>
    ) : (
      <div
        role={mediaError !== null ? "alert" : "status"}
        className="absolute inset-0 flex items-center justify-center p-4 text-center"
      >
        <div className={OVERLAY_PANEL}>
          <span
            className={`rounded-pill px-2.5 py-1 text-2xs font-semibold ${
              isPermanentUnavailable
                ? "bg-status-failed-soft text-status-failed"
                : "bg-status-warning-soft text-status-warning"
            }`}
          >
            {videoFailed
              ? "Preview playback failed"
              : mediaError !== null && previewInfo?.status !== "unavailable"
                ? "Connection failed"
                : unavailableReasonLabel(previewInfo?.reason ?? null)}
          </span>
          <h2 className="text-base font-semibold text-white">
            Video unavailable
          </h2>
          <p className="text-sm text-pretty text-white/75">
            {videoFailed
              ? "The preview video couldn't be played in this browser."
              : mediaError !== null && previewInfo?.status !== "unavailable"
                ? mediaError
                : (previewInfo?.message ??
                  "Preview isn't available for this moment.")}
          </p>
          {canRetryPreview && (
            <>
              {exportInfo?.status === "available" && !highlightsMode && (
                <p className="text-sm text-pretty text-white/55">
                  Your trim and export settings are kept. You can try the
                  preview again or export directly.
                </p>
              )}
              {exportInfo === null && (
                <p className="text-sm text-pretty text-white/55">
                  {highlightsMode ? "Trimming is" : "Trimming and export are"}{" "}
                  paused until the media limits load. Try again to load them.
                </p>
              )}
              {exportInfo !== null && exportInfo.status !== "available" && (
                <p className="text-sm text-pretty text-white/55">
                  {highlightsMode ? "Trimming is" : "Trimming and export are"}{" "}
                  paused while this clip can&apos;t be exported. Try again to
                  check.
                </p>
              )}
              <button
                type="button"
                onClick={retryPreview}
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Try again
              </button>
            </>
          )}
          {previewInfo?.reason === "source_unavailable" && !videoFailed && (
            <Link
              href="/"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Analyze with a local file
            </Link>
          )}
          {previewInfo?.reason && !videoFailed && (
            <p className="text-2xs text-white/50 tabular-nums">
              Reason: {previewInfo.reason}
            </p>
          )}
        </div>
      </div>
    );
  } else if (!highlightsMode && (!framingSettled || jobOptions === undefined)) {
    // Opaque, so the unframed video never shows through; only the inner block pulses.
    overlay = (
      <div
        data-testid="framing-skeleton"
        className="absolute inset-0 flex flex-col items-center gap-3 bg-surface-panel p-4"
      >
        <Skeleton className="w-full flex-1" />
        <p role="status" className="text-sm text-ink-secondary">
          {framing.status === "preparing"
            ? (framing.message ?? "Finding the facecam…")
            : "Loading the framing…"}
        </p>
      </div>
    );
  }

  const cropBoxes: CropBoxSpec[] = [];
  if (mainCrop && mainShape) {
    cropBoxes.push({
      id: "main",
      label: MAIN_BOX_LABEL[paneLayout],
      rect: mainCrop,
      shape: mainShape,
    });
  }
  if (facecamCrop) {
    cropBoxes.push({
      id: "facecam",
      label: "Facecam",
      rect: facecamCrop,
      shape: facecamShape,
    });
  }
  const aspect = sourceAspect(source);

  // The quiet line under the canvas: a failed export, the layout's fallback, crop tools.
  let note: ReactNode = null;
  if (render.kind === "done" && render.export.layout_note) {
    // The layout fell back for this render (#218): say what was rendered.
    note = <p>{render.export.layout_note}</p>;
  } else if (exportInfo?.status === "unavailable" && !highlightsMode) {
    note = (
      <p id={exportHintId}>
        Export unavailable ({unavailableReasonLabel(exportInfo.reason)}):{" "}
        {exportInfo.message ?? "This clip can't be exported right now."}
      </p>
    );
  } else if (cropActive) {
    note = (
      <p className="flex flex-wrap items-center justify-center gap-x-2">
        <span>
          {facecamCrop
            ? facecamNote(framing)
            : "Drag the box to pick what the clip shows."}
        </span>
        <Button
          variant="ghost"
          size="sm"
          onClick={resetFraming}
          disabled={!framingEdited}
        >
          Reset framing
        </Button>
        <Button size="sm" onClick={() => setCropMode(false)}>
          Done
        </Button>
      </p>
    );
  }

  return (
    <>
      <EditorTopBar
        back={{ href: backHref, label: backLabel }}
        title={title}
        actions={actions}
      />
      <MainContent
        // A phone and a desktop fit the screen: the canvas takes what the tools, the notes and
        // the timeline leave, so nothing hides under the phone's bottom bar.
        className={`flex min-h-0 flex-1 flex-col max-sm:h-[calc(100dvh-var(--editor-bar-height))] lg:h-[calc(100dvh-var(--editor-bar-height))] ${highlightsMode ? "" : "max-sm:pb-14"}`}
      >
        {highlightsMode && pickedIds.length > 0 && (
          <PickedClipsNav
            jobId={jobId}
            currentCandidateId={candidate.candidate_id}
            pickedIds={pickedIds}
            candidates={result.candidates}
          />
        )}
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <section
            aria-label="Clip preview"
            // On a phone a grid, whose middle row gives the canvas a definite height for its
            // container units (a column flex item's `cqh` resolves to 0 there).
            className="flex min-h-0 min-w-0 flex-1 flex-col items-center gap-3 px-3 py-3 max-sm:grid max-sm:grid-rows-[auto_minmax(12rem,1fr)_auto] max-sm:justify-items-center sm:order-1 sm:px-6"
          >
            {/* Empty for a highlights trim: the phone's grid keeps its three rows. */}
            <div
              data-crop-keep=""
              className="flex flex-wrap items-center justify-center gap-1"
            >
              {!highlightsMode && (
                <>
                  <LayoutMenu
                    layouts={layouts}
                    value={layout}
                    onChange={chooseLayout}
                    disabled={layouts.length === 0}
                  />
                  <CropToggle
                    pressed={cropActive}
                    onPressedChange={setCropMode}
                    disabled={
                      !usesMainCrop(layout) ||
                      exportInfo?.status !== "available"
                    }
                  />
                  <CaptionsMenu
                    styles={capabilities.captionStyles}
                    captions={captions}
                    style={captionStyle}
                    onChange={chooseCaptions}
                    available={captionsAvailable}
                    checking={captionsChecking}
                  />
                </>
              )}
            </div>
            <div className="[container-type:size] relative w-full max-sm:min-h-0 max-sm:self-stretch sm:max-lg:h-[min(68svh,600px)] sm:max-lg:flex-none lg:min-h-0 lg:flex-1">
              {/* Crop mode: the source frame with a small live preview beside it (below it on a
                  narrow screen). The canvas stays mounted, so playback carries on. */}
              <div
                className="absolute inset-0 flex flex-col items-center justify-center gap-3 lg:flex-row lg:gap-4"
                style={
                  {
                    "--crop-frame-narrow": `min(100cqw, 50cqh * ${aspect})`,
                    "--crop-frame-wide": `min(100cqw - 11rem, 100cqh * ${aspect})`,
                    "--crop-preview-narrow": `calc(100cqh - var(--crop-frame-narrow) / ${aspect} - 0.75rem)`,
                  } as CSSProperties
                }
              >
                {cropActive ? (
                  <CropFrame
                    lead={lead}
                    src={previewUrl}
                    pending={previewLoading}
                    source={source}
                    boxes={cropBoxes}
                    onChange={changeBox}
                    className="w-[var(--crop-frame-narrow)] lg:w-[var(--crop-frame-wide)]"
                  />
                ) : null}
                <EditorCanvas
                  src={previewUrl}
                  label={`Preview of clip ${candidate.rank}`}
                  layout={highlightsMode ? "source" : paneLayout}
                  mainCrop={mainCrop}
                  cropPath={mainEdit === undefined ? followPath : null}
                  parts={
                    highlightsMode || followPath
                      ? null
                      : shownParts(framedParts)
                  }
                  facecamCrop={facecamCrop}
                  facecamFocus={facecamFocus}
                  source={source}
                  facecamFraction={facecamFraction}
                  captionStyle={
                    captions && !highlightsMode ? captionStyle : null
                  }
                  captionOptions={captionOptions}
                  captionLines={
                    clipCaptions.status === "ready" ? clipCaptions.lines : null
                  }
                  captionsLoading={clipCaptions.status === "loading"}
                  captionsPreparing={clipCaptions.status === "preparing"}
                  mediaStartS={mediaStartS}
                  playing={playing}
                  playheadS={playheadS}
                  onVideo={handleVideo}
                  onLoadedMetadata={handleLoadedMetadata}
                  onTimeUpdate={handleTimeUpdate}
                  onPlayingChange={handlePlayingChange}
                  onError={() => {
                    // The video goes away with the error, so no `pause` follows: the transport
                    // shows Play again here.
                    setVideoFailed(true);
                    setPlaying(false);
                  }}
                  overlay={overlay}
                  className={
                    cropActive
                      ? "h-[var(--crop-preview-narrow)] shrink-0 lg:h-auto lg:w-40"
                      : "shrink-0"
                  }
                  style={
                    cropActive
                      ? undefined
                      : {
                          width: `min(100cqw, 100cqh * ${highlightsMode ? aspect : 9 / 16})`,
                        }
                  }
                />
              </div>
            </div>
            <div
              data-crop-keep=""
              className="flex min-h-8 max-w-xl flex-col items-center justify-center text-center text-sm text-ink-tertiary"
            >
              {render.kind === "failed" && (
                <p
                  role="alert"
                  className="flex flex-wrap items-center justify-center gap-x-2 text-status-failed"
                >
                  <span>
                    {render.unreachable
                      ? `Export failed. ${render.message}`
                      : `Export failed: ${render.message}`}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void exportClip()}
                  >
                    Try again
                  </Button>
                </p>
              )}
              {/* Kept mounted so screen readers announce a finished render and a fallback note
                  when they appear. */}
              <div role="status" aria-live="polite">
                {render.kind === "done" && (
                  <p className="inline-flex items-center gap-1.5 font-medium text-status-done motion-safe:animate-rise-in">
                    <CheckCircleIcon className="size-4" />
                    Clip ready.
                  </p>
                )}
                {note}
              </div>
            </div>
          </section>
          {!highlightsMode && (
            <ToolStrip
              active={panel}
              panelId={panelId}
              onToggle={(tool) => {
                if (tool === "captions" && panel !== "captions") {
                  showSpokenCaption();
                }
                setPanel((current) => (current === tool ? null : tool));
              }}
              onClose={closePanel}
              buttonRef={(tool, button) => {
                toolButtonsRef.current[tool] = button;
              }}
            />
          )}
          {panel && (
            // Beside the canvas the panel takes the height the canvas row has and scrolls inside
            // it: sized without its content (`contain: size`), so a tall panel (the captions with
            // their colours) never makes the row taller and pushes the timeline off the screen.
            <div
              data-crop-keep=""
              className="contents sm:order-2 sm:flex sm:w-[272px] sm:shrink-0 sm:pr-3 sm:[contain:size]"
            >
              <ToolPanel
                // A new element per tool, so switching tools on a phone moves focus too.
                key={panel}
                id={panelId}
                takeFocus={phone}
                title={panel === "layout" ? "Layout" : "Captions"}
                onClose={closePanel}
              >
                {panel === "layout" ? (
                  <LayoutPanelContent
                    layouts={layouts}
                    value={layout}
                    onChange={chooseLayout}
                    disabled={layouts.length === 0}
                    framingEdited={framingEdited}
                    onResetFraming={resetFraming}
                  />
                ) : (
                  <CaptionsPanelContent
                    styles={capabilities.captionStyles}
                    captions={captions}
                    style={captionStyle}
                    onChange={chooseCaptions}
                    captionOptions={captionOptions}
                    onCaptionOptionsChange={chooseCaptionOptions}
                    // Only a server that has answered can be too old: while /health is
                    // loading the control waits (disabled), and after a failed request it's
                    // offered as usual.
                    optionsSupported={
                      healthKnown ? capabilities.captionOptions : true
                    }
                    optionsPreview={!showVideo}
                    facecamShown={facecamInClip}
                    captionLines={
                      clipCaptions.status === "ready"
                        ? clipCaptions.lines
                        : null
                    }
                    phone={phone}
                    layout={paneLayout}
                    available={captionsAvailable}
                    checking={captionsChecking}
                  />
                )}
              </ToolPanel>
            </div>
          )}
        </div>
        <ClipTimeline
          jobId={jobId}
          candidateId={candidate.candidate_id}
          clip={{
            rank: candidate.rank,
            title: clipTitle,
            start_s: candidate.start_s,
            end_s: candidate.end_s,
          }}
          vodDurationS={result.vod.duration_s}
          reach={limitsKnown ? bounds : null}
          requestReady={media !== null || mediaError !== null}
          trim={trim}
          bounds={bounds}
          locked={trimLocked}
          lockMessage={lockMessage}
          statusId={trimStatusId}
          validationError={
            exportInfo?.status === "unavailable" ? null : validationError
          }
          playable={showVideo}
          playing={playing}
          playheadS={playheadS}
          lead={lead}
          mediaStartS={mediaStartS}
          parts={highlightsMode ? undefined : framedParts}
          onTrim={trimFromTimeline}
          onSeek={seekToVodTime}
          onTogglePlay={togglePlay}
        />
      </MainContent>
    </>
  );
}

/**
 * The picked moments in play order while the editor was opened from the highlights dialog.
 * Each is a link to this same editor on that moment (the list stays in its query, duplicates and
 * positions kept); the current moment is marked `aria-current="page"`.
 */
function PickedClipsNav({
  jobId,
  currentCandidateId,
  pickedIds,
  candidates,
}: {
  jobId: string;
  currentCandidateId: string;
  pickedIds: readonly string[];
  candidates: Candidate[];
}) {
  return (
    <nav
      aria-label="Picked clips"
      className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border-subtle px-3 py-1.5 sm:px-6"
    >
      <span className="shrink-0 text-xs font-medium text-ink-tertiary">
        Picked clips
      </span>
      <ul role="list" className="flex items-center gap-1">
        {pickedIds.map((id, index) => {
          const candidate = candidates.find((item) => item.candidate_id === id);
          const rank = candidate?.rank;
          const title = candidate ? titleFor(candidate) : id;
          const current = id === currentCandidateId;
          return (
            <li key={`${id}-${index}`}>
              <Link
                href={highlightsEditHref(jobId, id, pickedIds)}
                aria-current={current ? "page" : undefined}
                aria-label={
                  rank !== undefined
                    ? `Edit picked clip #${rank}: ${title}`
                    : `Edit picked clip ${id}`
                }
                className={`inline-flex max-w-52 items-center gap-1 rounded-pill px-2 py-1 text-xs font-medium transition-colors ${
                  current
                    ? "bg-accent-soft text-ink-primary"
                    : "text-ink-secondary hover:bg-surface-control hover:text-ink-primary"
                } ${FOCUS_RING}`}
              >
                {rank !== undefined && (
                  <span className="shrink-0 tabular-nums">#{rank}</span>
                )}
                <span className="truncate">{title}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
