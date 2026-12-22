"use client";

// Whole-stream timeline view (#67, made scrubbable in #189, restyled in #264, a VOD player since
// #309). A large player sits above a scrub track that spans the VOD: the measured chat rate
// (amber area) and loudness (line) from the result's `activity` (#213), and a span per ranked
// moment with its rank inside. The playhead is the player's position, the one time everything
// shows: clicking or dragging along the track moves the player, and playing moves the playhead.
// While dragging, the playhead snaps to a top moment's start when it comes close and lets go when
// dragged on (`timeline/snap.ts`); a click on a moment plays it from its start. The moment under
// the playhead is named under the player with a button to open its clip pop-up, and the top
// moments are listed beside the player (under the track on a phone).
//
// The player plays the VOD in Twitch's embedded player for a real analysis, or the server's
// preview files: the whole VOD from a local file, an upload or mock mode's sample, else the video
// around each top moment, with a line saying why the full VOD isn't playing
// (`timeline/player-source.ts`). An analysis of part of the VOD (`analysis_range`) starts zoomed
// to that part, with a toggle to the whole VOD, where the rest is dimmed. An older result without
// `activity` shows no curve, never an invented one (AGENTS.md § 6.3).

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { EmptyState } from "@/components/ui/empty-state";
import { InfoTip } from "@/components/ui/info-tip";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import type { Activity, AnalysisRange, Candidate } from "@/lib/api/types";
import { isYouTubeVideoId } from "@/lib/api/vod";
import { formatTime } from "@/lib/format";
import { titleFor } from "@/lib/reason";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import {
  activitySummary,
  drawableActivity,
  inStretch,
  missingStretches,
} from "./timeline/activity";
import { ActivityCurve, ChatGapSwatch } from "./timeline/activity-curve";
import {
  adjacentMomentStart,
  analyzedWindow,
  clamp,
  isInWindow,
  momentAt,
  pctOf,
  popoverAlign,
  RANK_LABEL_SLOT_PX,
  rankLabelLanes,
  rulerTicks,
  safeDuration,
  spanGeometry,
  timeAtClientX,
  type TimeWindow,
} from "./timeline/geometry";
import { MomentList } from "./timeline/moment-list";
import { placementScroll } from "./timeline/placement";
import { PlayerBar } from "./timeline/player-bar";
import {
  MOCK_NOTE,
  SAMPLE_NOTE,
  PLAYER_PENDING_TIMEOUT_MS,
  playerMode,
  wantsPreviews,
  type PlayerInputs,
  type TwitchStatus,
} from "./timeline/player-source";
import { ScrubPreview } from "./timeline/scrub-preview";
import { pressTarget, snapRadius, snapToMoment } from "./timeline/snap";
import {
  previewSourceFor,
  usePreviewMedia,
} from "./timeline/use-preview-media";
import { useVodSource } from "./timeline/use-vod-source";
import { VodPlayer, type VodPlayerHandle } from "./timeline/vod-player";

/** Moments drawn as numbered spans, snapped to and listed, when the page doesn't say how many. */
export const TOP_MOMENTS = 10;

/** Longest the view waits for the player to decide before it scrolls into place. */
const PLACE_WAIT_MS = 1500;

/** Pointer travel (px) after which a press counts as a drag rather than a click. */
const DRAG_THRESHOLD_PX = 5;

/** Where each lane's rank labels sit inside the track. */
const LANE_TOP = ["top-1.5", "bottom-1.5", "top-1/2 -translate-y-1/2"];

/** How far a rank label's centre stays inside the track's ends (its CSS `clamp`), in px. */
const LABEL_EDGE_PX = 12;

type Zoom = "range" | "whole";

/** How wide (px) a not-analyzed band must be to say "Not analyzed" inside it. */
const BAND_LABEL_MIN_PX = 96;

interface Press {
  x: number;
  dragged: boolean;
  /** Whether the player was playing when the press began (it resumes after a drag). */
  wasPlaying: boolean;
  radiusPx: number;
  /** The moment start the playhead is held at by the magnet, if any. */
  heldS: number | null;
  /** Where the playhead is now. */
  lastS: number;
}

/** The part of the VOD before (`start`) or after (`end`) the analyzed range, `pct` wide. */
function NotAnalyzedBand({
  side,
  pct,
  trackPx,
}: {
  side: "start" | "end";
  pct: number;
  trackPx: number;
}) {
  if (!(pct > 0)) return null;
  const labelled = trackPx > 0 && (pct / 100) * trackPx >= BAND_LABEL_MIN_PX;
  return (
    <span
      aria-hidden="true"
      data-testid="not-analyzed"
      style={{ width: `${pct}%` }}
      className={`pointer-events-none absolute inset-y-0 flex items-center justify-center border-dashed border-ink-tertiary bg-surface-elevated/75 ${
        side === "start" ? "left-0 border-r" : "right-0 border-l"
      }`}
    >
      {labelled && (
        <span className="text-2xs font-medium text-ink-secondary">
          Not analyzed
        </span>
      )}
    </span>
  );
}

/** The scrub track's width in pixels, 0 until it's measured (and in tests without layout). */
function useTrackWidth(): [(element: HTMLElement | null) => void, number] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, width];
}

/** A short buzz on a phone when the playhead snaps to a moment. */
function buzz(pointerType: string) {
  if (pointerType !== "touch") return;
  try {
    navigator.vibrate?.(8);
  } catch {
    // Not every browser lets a page vibrate; the snap still shows.
  }
}

export function StreamTimeline({
  jobId,
  durationS,
  candidates,
  scores,
  selectedId,
  onOpen,
  activity,
  analysisRange = null,
  topCount = TOP_MOMENTS,
}: {
  jobId: string;
  durationS: number;
  candidates: readonly Candidate[];
  /** Display scores (0–100) by candidate, for the moment list. */
  scores?: ReadonlyMap<string, number>;
  /** The moment whose pop-up is open, outlined on the track. */
  selectedId: string | null;
  onOpen: (candidate: Candidate) => void;
  /** The result's chat and loudness over the stream; omitted in older results (no curve). */
  activity?: Activity | null;
  /** The part of the VOD that was analyzed, when not all of it (contract § 4.1). */
  analysisRange?: AnalysisRange | null;
  /** How many of the best moments are the analysis's clips; the rest are lighter spans. */
  topCount?: number;
}) {
  const hintId = useId();
  const listHeadingId = useId();
  const pressRef = useRef<Press | null>(null);
  const playerRef = useRef<VodPlayerHandle | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  // The timeline: the hover label is kept inside it (see ScrubPreview).
  const panelRef = useRef<HTMLElement | null>(null);
  // The ruler and track: the hover label stays below its top, so the legend stays readable.
  const scaleRef = useRef<HTMLDivElement | null>(null);
  const [trackRef, trackPx] = useTrackWidth();
  const reducedMotion = usePrefersReducedMotion();
  const [zoom, setZoom] = useState<Zoom>("range");
  const [hoverS, setHoverS] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [heldS, setHeldS] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [twitch, setTwitch] = useState<TwitchStatus>("idle");

  const duration = safeDuration(durationS);
  const range = useMemo(
    () => analyzedWindow(analysisRange, duration),
    [analysisRange, duration],
  );
  // What the track shows: the analyzed part (the default when there is one) or the whole VOD.
  const zoomed = range !== null && zoom === "range";
  const viewStart = zoomed ? range.startS : 0;
  const viewEnd = zoomed ? range.endS : duration;
  const view: TimeWindow = useMemo(
    () => ({ startS: viewStart, endS: viewEnd }),
    [viewStart, viewEnd],
  );
  const viewLength = viewEnd - viewStart;
  const ranked = useMemo(
    () => [...candidates].sort((a, b) => a.rank - b.rank),
    [candidates],
  );
  const top = useMemo(() => ranked.slice(0, topCount), [ranked, topCount]);
  // The playhead starts on the moment whose pop-up is open, else on the best moment.
  const [timeS, setTimeS] = useState<number>(
    () =>
      ranked.find((c) => c.candidate_id === selectedId)?.start_s ??
      ranked[0]?.start_s ??
      0,
  );
  // Labels a label's width apart once the track is measured, so they never overlap at 375 px.
  const lanes = useMemo(
    () =>
      rankLabelLanes(
        top,
        view,
        trackPx > 0
          ? {
              gapPct: (RANK_LABEL_SLOT_PX / trackPx) * 100,
              edgePct: (LABEL_EDGE_PX / trackPx) * 100,
            }
          : {},
      ),
    [top, view, trackPx],
  );
  const ticks = useMemo(() => rulerTicks(view), [view]);
  const {
    sources,
    answered,
    ensure,
    markFailed,
    retry: retryPreviews,
  } = usePreviewMedia(jobId, top, duration);
  const vod = useVodSource(jobId);
  const youtube = isYouTubeVideoId(vod.videoId);
  // Whether the player stopped waiting to decide (see PLAYER_PENDING_TIMEOUT_MS).
  const [gaveUp, setGaveUp] = useState(false);
  // Bumped by "Try again", so the previews are asked for again.
  const [attempt, setAttempt] = useState(0);
  const inputs: PlayerInputs = {
    runner: vod.runner,
    videoId: vod.videoId,
    videoIdPending: vod.videoIdPending,
    localFile: vod.localFile,
    online: vod.online,
    twitch,
    sources,
    previewsAnswered: answered,
    durationS: duration,
    gaveUp,
  };
  const mode = playerMode(inputs);
  // Moments' media only when something here uses it: never just because the view opened.
  const previewsWanted = wantsPreviews(inputs);
  const drawable = useMemo(
    () => drawableActivity(activity, duration),
    [activity, duration],
  );
  const summary = useMemo(
    () => activitySummary(activity, duration),
    [activity, duration],
  );
  // Stretches where the chat replay has no data: drawn hatched, named in the legend (#304).
  const chatGaps = useMemo(
    () =>
      activity
        ? missingStretches(drawable.chat, activity.step_s, duration)
        : [],
    [activity, drawable, duration],
  );

  useEffect(() => {
    if (previewsWanted) void ensure();
  }, [previewsWanted, ensure, attempt]);

  // Undecided for too long (a request that never answers): say what there is.
  const undecided = mode.kind === "pending";
  useEffect(() => {
    if (!undecided || gaveUp) return;
    const timer = setTimeout(() => setGaveUp(true), PLAYER_PENDING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [undecided, gaveUp]);

  // A clip's pop-up over the timeline, opened any way (here, a link, Back or Forward), has its
  // own video: this one stops.
  useEffect(() => {
    if (selectedId !== null) playerRef.current?.pause();
  }, [selectedId]);

  // Shown for the first time: scroll once so the player and the track are on screen together
  // (the header and toolbar above would push the track below the first screen). It waits for the
  // player to decide what it plays, since a line under it may still appear, but no longer than
  // PLACE_WAIT_MS. Never again for this view: not on re-renders, nor when the page shows again
  // (Back from the editor keeps its scroll). No focus moves; no smooth scroll under reduced motion.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const placedRef = useRef(false);
  const decided = mode.kind !== "pending";
  useEffect(() => {
    if (placedRef.current) return;
    let frame = 0;
    const place = () => {
      const root = rootRef.current;
      const track = root?.querySelector('[data-testid="scrub-track"]');
      if (!root || !track || placedRef.current) return;
      placedRef.current = true;
      const delta = placementScroll({
        viewTop: root.getBoundingClientRect().top,
        trackBottom: track.getBoundingClientRect().bottom,
        viewportHeight: window.innerHeight,
      });
      if (delta === null) return;
      const still =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollBy({ top: delta, behavior: still ? "auto" : "smooth" });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (decided) frame = requestAnimationFrame(place);
    else timer = setTimeout(place, PLACE_WAIT_MS);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [decided]);

  if (candidates.length === 0) {
    return (
      <EmptyState
        heading="h3"
        title="No moments on this timeline"
        description={
          youtube
            ? "This analysis did not find any moments to plot across the video."
            : "This analysis did not find any moments to plot across the stream."
        }
      />
    );
  }

  const topIds = new Set(top.map((c) => c.candidate_id));
  const others = ranked.filter((c) => !topIds.has(c.candidate_id));
  const shownTop = top.filter((c) => isInWindow(c, view));
  const shownOthers = others.filter((c) => isInWindow(c, view));
  const chronologicalTop = [...top].sort(
    (a, b) => a.start_s - b.start_s || a.rank - b.rank,
  );
  const topStarts = shownTop.map((c) => c.start_s);

  const moment = momentAt(timeS, ranked, duration);
  const heldMoment =
    heldS !== null ? (shownTop.find((c) => c.start_s === heldS) ?? null) : null;
  const previousStart = adjacentMomentStart(timeS, top, -1);
  const nextStart = adjacentMomentStart(timeS, top, 1);
  const nextMoment =
    nextStart !== null
      ? (chronologicalTop.find((c) => c.start_s === nextStart) ?? null)
      : null;
  const playheadPct = pctOf(timeS, view);

  const fileSource =
    mode.kind === "file"
      ? previewSourceFor(timeS, sources, moment?.candidate_id ?? null)
      : null;
  const canPlay =
    mode.kind === "twitch" ? twitch === "ready" : fileSource !== null;
  const momentsWithVideo = top.filter(
    (c) => previewSourceFor(c.start_s, sources, c.candidate_id) !== null,
  ).length;
  const canRetry =
    mode.kind === "none" ||
    (mode.kind === "file" &&
      mode.note !== null &&
      mode.note !== MOCK_NOTE &&
      mode.note !== SAMPLE_NOTE);

  const hoverMoment =
    hoverS !== null ? momentAt(hoverS, ranked, duration) : null;
  const hoverVisible = hoverS !== null && !dragging;
  const hoverSource =
    hoverS !== null
      ? previewSourceFor(hoverS, sources, hoverMoment?.candidate_id ?? null)
      : null;
  const hoverPct = hoverS !== null ? pctOf(hoverS, view) : 0;

  // --- The playhead: one time for the player, the track, the bar and the list ---------------

  function moveTo(next: number, settle = true) {
    const clamped = clamp(next, 0, duration);
    setTimeS(clamped);
    playerRef.current?.seek(clamped, settle);
    if (mode.kind === "file") void ensure();
  }

  function handlePlayerTime(next: number) {
    // While the pointer holds the playhead, it decides where the playhead is.
    if (pressRef.current) return;
    setTimeS(clamp(next, 0, duration));
  }

  function togglePlay() {
    if (!canPlay) return;
    if (playing) {
      playerRef.current?.pause();
      return;
    }
    // At the end (of the stream shown, or of the file playing), Play starts over.
    const end = fileSource ? Math.min(fileSource.endS, viewEnd) : viewEnd;
    if (timeS >= end - 0.5) {
      moveTo(fileSource ? Math.max(fileSource.startS, viewStart) : viewStart);
    }
    playerRef.current?.play();
  }

  /** "Try again": forget what failed and choose the player's source anew. */
  function retrySource() {
    setTwitch("idle");
    setGaveUp(false);
    retryPreviews();
    vod.retry();
    setAttempt((n) => n + 1);
  }

  function playMoment(candidate: Candidate) {
    moveTo(candidate.start_s);
    playerRef.current?.play();
  }

  function openClip(candidate: Candidate) {
    playerRef.current?.pause();
    onOpen(candidate);
  }

  function goToAdjacent(direction: 1 | -1) {
    const target = direction === 1 ? nextStart : previousStart;
    if (target !== null) moveTo(target);
  }

  function toggleFullscreen() {
    const frame = frameRef.current;
    if (!frame) return;
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void frame.requestFullscreen?.().catch(() => undefined);
  }

  // --- Scrub track: pointer -------------------------------------------------------------------

  function pointerTime(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return { rawS: timeAtClientX(event.clientX, rect, view), px: rect.width };
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const { rawS, px } = pointerTime(event);
    const radiusPx = snapRadius(event.pointerType);
    const hit = pressTarget({
      rawS,
      moments: shownTop,
      view,
      trackPx: px,
      radiusPx,
    });
    pressRef.current = {
      x: event.clientX,
      dragged: false,
      wasPlaying: playing,
      radiusPx,
      heldS: hit.targetS,
      lastS: hit.timeS,
    };
    // Keep receiving moves past the track's edges while dragging.
    const track = event.currentTarget;
    if (typeof track.setPointerCapture === "function") {
      try {
        track.setPointerCapture(event.pointerId);
      } catch {
        // Not every environment can capture this pointer; scrubbing still works inside the track.
      }
    }
    setHoverS(null);
    setHeldS(hit.targetS);
    moveTo(hit.timeS);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const press = pressRef.current;
    const { rawS, px } = pointerTime(event);
    if (!press) {
      if (event.pointerType !== "touch") setHoverS(rawS);
      return;
    }
    if (!press.dragged) {
      if (Math.abs(event.clientX - press.x) <= DRAG_THRESHOLD_PX) return;
      press.dragged = true;
      setDragging(true);
      if (press.wasPlaying) playerRef.current?.pause();
    }
    const snap = snapToMoment({
      rawS,
      targets: topStarts,
      view,
      trackPx: px,
      radiusPx: press.radiusPx,
      heldS: press.heldS,
    });
    if (snap.targetS !== null && snap.targetS !== press.heldS) {
      buzz(event.pointerType);
    }
    press.heldS = snap.targetS;
    press.lastS = clamp(snap.timeS, 0, duration);
    setHeldS(snap.targetS);
    moveTo(snap.timeS, false);
  }

  function endPress() {
    const press = pressRef.current;
    pressRef.current = null;
    setHeldS(null);
    if (!press?.dragged) return;
    setDragging(false);
    playerRef.current?.seek(press.lastS, true);
    if (press.wasPlaying) playerRef.current?.play();
  }

  // --- Scrub track: keyboard (role="slider") ---------------------------------------------------

  function handleTrackKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const step = Math.max(1, viewLength / 100) * (event.shiftKey ? 10 : 1);
    let next: number | null = null;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowUp":
        next = timeS + step;
        break;
      case "ArrowLeft":
      case "ArrowDown":
        next = timeS - step;
        break;
      case "PageDown":
        next = nextStart ?? timeS;
        break;
      case "PageUp":
        next = previousStart ?? timeS;
        break;
      case "Home":
        next = viewStart;
        break;
      case "End":
        next = viewEnd;
        break;
      case "Enter":
        event.preventDefault();
        if (moment) openClip(moment);
        return;
      case " ":
      case "k":
      case "K":
        event.preventDefault();
        if (!event.repeat) togglePlay();
        return;
      default:
        return;
    }
    event.preventDefault();
    moveTo(clamp(next, viewStart, viewEnd));
  }

  function changeZoom(next: Zoom) {
    setZoom(next);
    setHoverS(null);
  }

  // Times are read against what the track shows: the analyzed part when zoomed to it.
  const sliderValueText = `${formatTime(timeS)} ${
    zoomed
      ? `in the analyzed part, ${formatTime(viewStart)} to ${formatTime(viewEnd)}`
      : `of ${formatTime(duration)}`
  }${
    moment
      ? `, inside moment ${moment.rank}: ${titleFor(moment)}. Press Enter to open its clip.`
      : ", no ranked moment here."
  }`;

  // The playhead glides between the player's time reports, but jumps when the user moves it.
  const glide = playing && !dragging && !reducedMotion;

  return (
    <div
      ref={rootRef}
      data-testid="stream-timeline"
      className="grid min-w-0 grid-cols-1 gap-x-6 gap-y-5 lg:grid-cols-[minmax(0,1fr)_minmax(17rem,22rem)]"
    >
      {/* The player, kept in view on a phone while the track and list scroll under it. Its
          `before:` strip fills the few pixels between it and the top bar, so nothing scrolling
          under them shows through there. */}
      <section
        aria-label={youtube ? "Video player" : "VOD player"}
        className="sticky top-12 z-20 flex min-w-0 flex-col gap-2 bg-surface-canvas pb-2 before:absolute before:inset-x-0 before:-top-3 before:h-3 before:bg-surface-canvas sm:static sm:pb-0 sm:before:hidden lg:col-start-1 lg:row-start-1"
      >
        <VodPlayer
          ref={playerRef}
          frameRef={frameRef}
          mode={mode}
          sources={sources}
          timeS={timeS}
          momentId={moment?.candidate_id ?? null}
          momentsWithVideo={momentsWithVideo}
          momentCount={top.length}
          playing={playing}
          muted={muted}
          onTime={handlePlayerTime}
          onPlayingChange={setPlaying}
          onTwitchStatus={setTwitch}
          onSourceError={markFailed}
          onTogglePlay={togglePlay}
          onRetry={canRetry ? retrySource : undefined}
          twitchOpening={twitch !== "ready"}
        />
        <PlayerBar
          timeS={timeS}
          endS={viewEnd}
          playing={playing}
          canPlay={canPlay}
          hasPrevious={previousStart !== null}
          hasNext={nextStart !== null}
          moment={moment}
          nextMoment={nextMoment}
          scores={scores}
          muted={muted}
          onTogglePlay={togglePlay}
          onPrevious={() => goToAdjacent(-1)}
          onNext={() => goToAdjacent(1)}
          onOpen={openClip}
          onJump={(candidate) => moveTo(candidate.start_s)}
          onToggleMute={
            mode.kind === "file" ? () => setMuted((m) => !m) : undefined
          }
          onFullscreen={mode.kind === "file" ? toggleFullscreen : undefined}
        />
      </section>

      <section
        ref={panelRef}
        aria-label="Stream timeline"
        className="flex min-w-0 flex-col gap-2 lg:col-span-2 lg:row-start-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <ul
            aria-label="Timeline legend"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-secondary"
          >
            <li className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="h-2.5 w-3 rounded-[3px] border border-accent bg-accent/25"
              />
              Top moment
            </li>
            {others.length > 0 && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-3 rounded-[3px] bg-ink-tertiary/30"
                />
                Other moment
              </li>
            )}
            {drawable.chat && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-3 rounded-[3px] border-t-2 border-signal/80 bg-signal/25"
                />
                Chat activity
              </li>
            )}
            {chatGaps.length > 0 && (
              <li className="inline-flex items-center gap-1.5">
                <ChatGapSwatch />
                No chat data
              </li>
            )}
            {drawable.loudness && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-0.5 w-3 rounded-pill bg-loudness"
                />
                Loudness
              </li>
            )}
            {range && !zoomed && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-3 rounded-[3px] border border-dashed border-ink-tertiary bg-surface-elevated"
                />
                Not analyzed
              </li>
            )}
          </ul>
          <div className="flex items-center gap-1.5">
            {range && (
              <SegmentedToggle
                label="Timeline shows"
                size="sm"
                value={zoomed ? "range" : "whole"}
                onChange={changeZoom}
                options={[
                  {
                    value: "range",
                    label: `Analyzed ${formatTime(range.startS)}–${formatTime(range.endS)}`,
                  },
                  {
                    value: "whole",
                    label: youtube ? "Whole video" : "Whole VOD",
                  },
                ]}
              />
            )}
            <InfoTip label="About the timeline" side="bottom">
              The stream over time, with its chat and loudness; the numbered
              spans are the top moments (#1 is the best). Click or drag along it
              to move the player: dragging snaps to a top moment when it comes
              close. With the keyboard, arrows move through the{" "}
              {youtube ? "video" : "stream"}, Page Up and Page Down jump between
              top moments, Space plays and pauses, and Enter opens the clip
              under the playhead.
            </InfoTip>
          </div>
        </div>
        {summary && (
          <p className="sr-only" data-testid="activity-summary">
            {summary}
          </p>
        )}

        <div ref={scaleRef} className="flex min-w-0 flex-col gap-1">
          {/* Time ruler on the same percentage scale as every span below. */}
          <div
            aria-hidden="true"
            className="relative h-4 w-full text-2xs text-ink-tertiary tabular-nums"
          >
            {ticks.map((tick, index) => {
              const edge =
                tick.pct === 0
                  ? ""
                  : tick.pct === 100
                    ? "-translate-x-full"
                    : "-translate-x-1/2";
              // Narrow screens keep the ends and every other interior label, but none
              // close enough to an end label to run into it.
              const interior = tick.pct > 0 && tick.pct < 100;
              const narrowHidden =
                interior && (index % 2 === 1 || tick.pct < 25 || tick.pct > 75)
                  ? "hidden sm:inline"
                  : "";
              return (
                <span
                  key={tick.seconds}
                  data-ruler-tick={tick.seconds}
                  style={{ left: `${tick.pct}%` }}
                  className={`absolute top-0 whitespace-nowrap ${edge} ${narrowHidden}`}
                >
                  {formatTime(tick.seconds)}
                </span>
              );
            })}
          </div>

          {/* Scrub track: activity, moment spans with their ranks, and the playhead. */}
          <div className="relative">
            <ScrubPreview
              visible={hoverVisible}
              leftPct={hoverPct}
              align={popoverAlign(hoverPct)}
              timeLabel={formatTime(hoverS ?? 0)}
              momentLabel={
                hoverMoment
                  ? `#${hoverMoment.rank} · ${titleFor(hoverMoment)}`
                  : null
              }
              hint={
                hoverMoment
                  ? "Click to play it"
                  : hoverS !== null && inStretch(hoverS, chatGaps)
                    ? "No chat data here"
                    : null
              }
              source={hoverSource}
              timeS={hoverS ?? 0}
              onSourceError={markFailed}
              boundsRef={panelRef}
              topRef={scaleRef}
              reserveFrame={sources.length > 0}
            />
            <div
              ref={trackRef}
              role="slider"
              tabIndex={0}
              aria-label="Playhead"
              aria-describedby={hintId}
              aria-valuemin={Math.round(viewStart)}
              aria-valuemax={Math.round(viewEnd)}
              aria-valuenow={Math.round(timeS)}
              aria-valuetext={sliderValueText}
              data-testid="scrub-track"
              data-dragging={dragging ? "true" : undefined}
              onPointerEnter={() => {
                if (previewsWanted) void ensure();
              }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={endPress}
              onPointerCancel={endPress}
              onPointerLeave={() => setHoverS(null)}
              onFocus={() => {
                if (previewsWanted) void ensure();
              }}
              onKeyDown={handleTrackKeyDown}
              className={`relative h-28 w-full touch-pan-y overflow-hidden rounded-control bg-surface-panel select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:h-32 ${
                dragging ? "cursor-grabbing" : "cursor-pointer"
              }`}
            >
              {/* Faint gridlines at the ruler's ticks. */}
              {ticks
                .filter((tick) => tick.pct > 0 && tick.pct < 100)
                .map((tick) => (
                  <span
                    key={tick.seconds}
                    aria-hidden="true"
                    style={{ left: `${tick.pct}%` }}
                    className="pointer-events-none absolute inset-y-0 w-px bg-border-subtle"
                  />
                ))}

              {/* Measured chat and loudness, under the moment spans: drawn for the whole
                  VOD and stretched so the part on screen fills the track. */}
              <div
                aria-hidden="true"
                data-testid="activity-layer"
                style={{
                  left: `${(-viewStart / viewLength) * 100}%`,
                  width: `${(duration / viewLength) * 100}%`,
                }}
                className="pointer-events-none absolute inset-y-0"
              >
                <ActivityCurve activity={activity} durationS={duration} />
              </div>

              {/* The whole VOD of a ranged analysis: what wasn't analyzed is a lighter band
                  over the curve, with a dashed line at each end of the range, so it reads with or
                  without activity behind it. A band wide enough says so. */}
              {range && !zoomed && (
                <>
                  <NotAnalyzedBand
                    side="start"
                    pct={pctOf(range.startS, view)}
                    trackPx={trackPx}
                  />
                  <NotAnalyzedBand
                    side="end"
                    pct={100 - pctOf(range.endS, view)}
                    trackPx={trackPx}
                  />
                </>
              )}

              {/* Lower-ranked moments first so the top moments paint over them. */}
              {shownOthers.map((candidate) => {
                const { leftPct, widthPct } = spanGeometry(candidate, view);
                const isSelected = candidate.candidate_id === selectedId;
                return (
                  <span
                    key={candidate.candidate_id}
                    aria-hidden="true"
                    data-span-id={candidate.candidate_id}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className={`pointer-events-none absolute inset-y-0 min-w-0.5 ${
                      isSelected
                        ? "border-x-2 border-ink-primary bg-ink-tertiary/35"
                        : "bg-ink-tertiary/20"
                    }`}
                  />
                );
              })}
              {[...shownTop].reverse().map((candidate) => {
                const { leftPct, widthPct } = spanGeometry(candidate, view);
                const isSelected = candidate.candidate_id === selectedId;
                const isCurrent =
                  moment?.candidate_id === candidate.candidate_id;
                const isHeld =
                  heldMoment?.candidate_id === candidate.candidate_id;
                return (
                  <span
                    key={candidate.candidate_id}
                    aria-hidden="true"
                    data-span-id={candidate.candidate_id}
                    data-span-left-pct={leftPct.toFixed(2)}
                    data-span-width-pct={widthPct.toFixed(2)}
                    data-current={isCurrent ? "true" : undefined}
                    data-snapped={isHeld ? "true" : undefined}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className={`pointer-events-none absolute inset-y-0 min-w-0.5 border-x transition-colors duration-150 motion-reduce:transition-none ${
                      isSelected
                        ? "border-x-2 border-ink-primary bg-accent/40"
                        : isHeld || isCurrent
                          ? "border-accent bg-accent/35"
                          : "border-accent/70 bg-accent/15"
                    }`}
                  />
                );
              })}

              {/* Each top moment's rank, inside its span (lanes keep close ones apart;
                  one with no room left is only a span). */}
              {shownTop.map((candidate) => {
                const lane = lanes.get(candidate.candidate_id);
                if (lane === undefined) return null;
                const { leftPct, widthPct } = spanGeometry(candidate, view);
                const isSelected = candidate.candidate_id === selectedId;
                const isActive =
                  heldMoment?.candidate_id === candidate.candidate_id ||
                  moment?.candidate_id === candidate.candidate_id;
                return (
                  <span
                    key={candidate.candidate_id}
                    aria-hidden="true"
                    data-rank-label={candidate.candidate_id}
                    data-lane={lane}
                    data-center-pct={(leftPct + widthPct / 2).toFixed(2)}
                    style={{
                      // Centred on the span, but never cut off at the track's ends.
                      left: `clamp(0.75rem, ${leftPct + widthPct / 2}%, calc(100% - 0.75rem))`,
                    }}
                    className={`pointer-events-none absolute z-[1] flex h-5 min-w-5 -translate-x-1/2 items-center justify-center rounded-pill px-1 text-2xs font-bold tabular-nums transition-transform duration-150 motion-reduce:transition-none ${
                      LANE_TOP[lane] ?? LANE_TOP[0]
                    } ${isActive ? "scale-125" : ""} ${
                      isSelected
                        ? "bg-ink-primary text-surface-canvas"
                        : "bg-accent text-accent-ink"
                    }`}
                  >
                    {candidate.rank}
                  </span>
                );
              })}

              {/* Where the pointer is, before it presses. */}
              {hoverVisible && (
                <span
                  aria-hidden="true"
                  data-testid="hover-line"
                  style={{ left: `${hoverPct}%` }}
                  className="pointer-events-none absolute inset-y-0 z-10 w-px -translate-x-1/2 bg-ink-primary/40"
                />
              )}

              {/* The playhead: the player's position. Accent while a moment holds it. */}
              <span
                aria-hidden="true"
                data-testid="playhead"
                data-snapped={heldMoment ? "true" : undefined}
                style={{ left: `${playheadPct}%` }}
                className={`pointer-events-none absolute inset-y-0 z-20 w-0.5 -translate-x-1/2 ${
                  heldMoment ? "bg-accent" : "bg-ink-primary"
                } ${glide ? "transition-[left] duration-100 ease-linear" : ""}`}
              >
                <span
                  className={`absolute top-0 left-1/2 size-2.5 -translate-x-1/2 rounded-pill ${
                    heldMoment
                      ? "bg-accent ring-4 ring-accent/30"
                      : "bg-ink-primary"
                  }`}
                />
              </span>
            </div>
          </div>
          <p id={hintId} className="sr-only">
            Left and Right arrows move through the{" "}
            {youtube ? "video" : "stream"}, Page Up and Page Down jump between
            top moments, Space plays and pauses, and Enter opens the clip under
            the playhead.
          </p>
        </div>
      </section>

      <MomentList
        moments={chronologicalTop}
        currentId={moment?.candidate_id ?? null}
        selectedId={selectedId}
        playing={playing}
        scores={scores}
        headingId={listHeadingId}
        onPlay={playMoment}
        onOpen={openClip}
        className="lg:relative lg:col-start-2 lg:row-start-1"
      />
    </div>
  );
}
