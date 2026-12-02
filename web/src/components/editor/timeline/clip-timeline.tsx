"use client";

// The clip editor's timeline (#272, contract § 6.8): a toolbar (play/pause, the time, zoom and
// Fit), then a ruler, the clip's chip, the filmstrip with the trim handles, the waveform and the
// chat lane over the span the trim handles can reach. Click or drag the ruler and lanes to move
// the playhead; it follows the canvas while it plays. Keys: Space plays, ←/→ step a frame
// (Shift: 1 s), I and O set the start and end at the playhead.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { PauseIcon, PlayIcon } from "@/components/ui/icons";
import { getApiClient } from "@/lib/api/client";
import type { Filmstrip, FramedPart } from "@/lib/api/types";
import type { TrimBounds, TrimInterval } from "@/lib/trim";

import { FilmstripLane } from "./filmstrip";
import {
  boundsWithin,
  clamp,
  contentWidth,
  fallbackSpan,
  formatEdgeTime,
  FRAME_S,
  initialPxPerS,
  pxPerSToSlider,
  requestSpan,
  rulerTicks,
  scrollToShow,
  setInAt,
  setOutAt,
  sliderToPxPerS,
  timeToX,
  xToTime,
  zoomRange,
  type Span,
  type View,
} from "./geometry";
import { MarkInIcon, MarkOutIcon, ZoomInIcon, ZoomOutIcon } from "./icons";
import { chatPaths, VIEW_H, VIEW_W, waveformPath } from "./lanes";
import { PlayheadLine, TimeReadout } from "./live-time";
import { RulerLabels } from "./ruler-labels";
import { TrimRange } from "./trim-range";
import { useClipTimeline, type TimelineRequest } from "./use-clip-timeline";

/** Room left and right of the lanes, so a handle at the span's edge can still be grabbed. */
const GUTTER = 16;
const RULER_H = 24;
const CHIP_H = 22;
const FILM_H = 48;
const WAVE_H = 32;
const CHAT_H = 24;
const GAP = 4;
const CHIP_TOP = RULER_H + GAP;
const FILM_TOP = CHIP_TOP + CHIP_H + GAP;
const WAVE_TOP = FILM_TOP + FILM_H + GAP;
const CHAT_TOP = WAVE_TOP + WAVE_H + GAP;
const LANES_H = CHAT_TOP + CHAT_H;
/** The playhead's knob sits on the ruler's ticks, under the time labels. */
const PLAYHEAD_TOP = 14;
/** The trim range's grab bars (`TrimRange`): a note inside the range stays between them. */
const GRAB_BAR_W = 12;
/** Before the scroller is measured (and in tests, which have no layout). */
const DEFAULT_VIEWPORT_PX = 960;
const SLIDER_STEPS = 1000;
/** How far one zoom button press moves the slider. */
const ZOOM_STEP = 0.125;
/** A touch that moves less than this is a tap (it moves the playhead), not a scroll. */
const TAP_SLOP_PX = 8;

const NO_FILMSTRIP: Filmstrip = {
  status: "unavailable",
  url: null,
  frame_count: 0,
  frame_times_s: [],
  tile_width: null,
  tile_height: null,
};

/** What a framing part shows, for the mark where the export switches to it. */
const PART_SHOWS: Readonly<Record<string, string>> = {
  facecam: "the facecam over the gameplay",
  full_camera: "the streamer's camera",
  gameplay: "the gameplay",
};

/**
 * Where an export framed part by part (`Framing.parts`, § 6.7) switches framing: each part's start
 * after the first, with what it shows from there. None for a clip framed one way throughout.
 */
export function framingSwitches(
  parts: readonly FramedPart[] | null | undefined,
): { atS: number; shows: string }[] {
  if (!parts || parts.length < 2) return [];
  const switches: { atS: number; shows: string }[] = [];
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (part.kind === parts[index - 1].kind) continue;
    if (!Number.isFinite(part.start_s)) continue;
    switches.push({
      atS: part.start_s,
      shows: PART_SHOWS[part.kind] ?? "another framing",
    });
  }
  return switches;
}

export interface TimelineClip {
  rank: number;
  title: string;
  /** The candidate's own interval: where the edges snap. */
  start_s: number;
  end_s: number;
}

export interface ClipTimelineProps {
  jobId: string;
  candidateId: string;
  clip: TimelineClip;
  vodDurationS: number;
  /** The export bounds once they're known (export `available`), else null. */
  reach: TrimBounds | null;
  /** Ask for the timeline: the media answer (or its failure) is in. */
  requestReady: boolean;
  trim: TrimInterval;
  /** The bounds a trim is checked against (§ 5). */
  bounds: TrimBounds;
  /** Trim edits wait for the export limits; `lockMessage` says why. */
  locked: boolean;
  lockMessage: string;
  statusId: string;
  validationError: string | null;
  /** The preview plays: Space and the play button work. */
  playable: boolean;
  playing: boolean;
  /** The resting playhead in VOD time. */
  playheadS: number;
  /** The canvas's lead video, which the playhead follows while it plays. */
  lead: HTMLVideoElement | null;
  mediaStartS: number;
  /**
   * How the export frames the clip part by part (Split facecam with the server's framing), so the
   * timeline can mark where the picture switches; null when it's framed one way.
   */
  parts?: readonly FramedPart[] | null;
  onTrim: (next: TrimInterval) => void;
  onSeek: (vodTimeS: number) => void;
  onTogglePlay: () => void;
}

/**
 * A form field: keys typed there are text, not shortcuts. Menus, dialogs and anything marked
 * `data-owns-keys` (the editor's tool panels and sheets) keep their keys too.
 */
function ownsKeys(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return (
    target.closest(
      'input, textarea, select, [role="dialog"], [role="menu"], [role="listbox"], [data-owns-keys]',
    ) !== null
  );
}

/** A control that Space presses: Space there activates it, not playback. */
function pressesOnSpace(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'button, a[href], summary, [role="button"], [role="switch"], [role="checkbox"], [role="tab"], [role="menuitem"], [role="menuitemradio"]',
    ) !== null
  );
}

export function ClipTimeline(props: ClipTimelineProps) {
  const {
    jobId,
    candidateId,
    clip,
    vodDurationS,
    reach,
    requestReady,
    trim,
    bounds,
    locked,
    playheadS,
  } = props;

  // --- Data -------------------------------------------------------------------------------

  const request: TimelineRequest = reach
    ? requestSpan(reach, clip)
    : requestReady
      ? "default"
      : null;
  const data = useClipTimeline(jobId, candidateId, request);
  const timeline = data.status === "ready" ? data.timeline : null;
  const lanesReady = timeline?.status === "ready";

  // Lay out from what the server served, which can change between polls (§ 6.8).
  const span: Span =
    timeline && timeline.end_s > timeline.start_s
      ? { startS: timeline.start_s, endS: timeline.end_s }
      : fallbackSpan(reach, clip, vodDurationS);
  const trimBounds = boundsWithin(bounds, span);

  // --- Zoom and scroll --------------------------------------------------------------------

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const [viewportPx, setViewportPx] = useState(0);
  useEffect(() => {
    const element = scrollerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() =>
      setViewportPx(element.clientWidth),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const scrollerPx = viewportPx || DEFAULT_VIEWPORT_PX;
  const lanesViewport = Math.max(1, scrollerPx - 2 * GUTTER);

  const range = zoomRange(lanesViewport, span);
  // Null until the user zooms: the starting zoom, which frames the clip.
  const [zoomChoice, setZoomChoice] = useState<number | null>(null);
  const zoomValue =
    zoomChoice ??
    pxPerSToSlider(
      initialPxPerS(lanesViewport, span, {
        startS: clip.start_s,
        endS: clip.end_s,
      }),
      range,
    );
  const pxPerS = sliderToPxPerS(zoomValue, range);
  const view: View = useMemo(
    () => ({ startS: span.startS, endS: span.endS, pxPerS }),
    [span.startS, span.endS, pxPerS],
  );
  const width = contentWidth(view);

  // Where the view sits. Until the user scrolls, zooms or trims, every new layout (the scroller's
  // first size, each span the server serves, a resize) centres the trimmed range, so the clip
  // opens in view however the answers race. After that the time in the middle of the viewport
  // stays there, and a zoom keeps its own anchor.
  const placedByUser = useRef(false);
  const middleS = useRef<number | null>(null);
  const expectedScroll = useRef<number | null>(null);
  const zoomAnchor = useRef<{ timeS: number; offsetPx: number } | null>(null);
  const layout = useRef({ view, viewportPx, trimMidS: 0 });
  useLayoutEffect(() => {
    layout.current = {
      view,
      viewportPx,
      trimMidS: (trim.startS + trim.endS) / 2,
    };
  });

  /** Scroll the lanes, remembering the position (so it isn't taken for the user's) and its middle. */
  const scrollLanes = useCallback((left: number) => {
    const element = scrollerRef.current;
    if (!element) return;
    element.scrollLeft = left;
    expectedScroll.current = element.scrollLeft;
    const { view: current, viewportPx: width } = layout.current;
    middleS.current = xToTime(element.scrollLeft + width / 2 - GUTTER, current);
  }, []);

  useLayoutEffect(() => {
    if (viewportPx === 0 || !scrollerRef.current) return;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    const timeS = anchor
      ? anchor.timeS
      : placedByUser.current && middleS.current !== null
        ? middleS.current
        : layout.current.trimMidS;
    const offsetPx = anchor ? anchor.offsetPx : viewportPx / 2;
    scrollLanes(scrollToShow(timeS, offsetPx - GUTTER, view, lanesViewport));
  }, [view, viewportPx, lanesViewport, scrollLanes]);

  /** A scroll the timeline didn't make is the user's: from then on the view stays where they put it. */
  function handleScroll() {
    const element = scrollerRef.current;
    if (!element) return;
    if (
      expectedScroll.current === null ||
      Math.abs(element.scrollLeft - expectedScroll.current) > 1
    ) {
      placedByUser.current = true;
    }
    const { view: current, viewportPx: width } = layout.current;
    middleS.current = xToTime(element.scrollLeft + width / 2 - GUTTER, current);
  }

  function changeZoom(next: number) {
    const value = clamp(next, 0, 1);
    // A zoom that changes nothing (Fit at Fit) leaves no anchor behind for a later layout.
    if (Math.abs(sliderToPxPerS(value, range) - pxPerS) < 1e-9) return;
    placedByUser.current = true;
    const element = scrollerRef.current;
    if (element && viewportPx > 0) {
      const left = element.scrollLeft;
      const playheadAt = GUTTER + timeToX(playheadS, view) - left;
      const offsetPx =
        playheadS >= view.startS &&
        playheadS <= view.endS &&
        playheadAt >= 0 &&
        playheadAt <= scrollerPx
          ? playheadAt
          : scrollerPx / 2;
      zoomAnchor.current = {
        timeS: xToTime(left + offsetPx - GUTTER, view),
        offsetPx,
      };
    }
    setZoomChoice(value);
  }

  /** While playing, turn the page when the playhead reaches the right edge (or leaves the view). */
  const followPlayhead = useCallback(
    (x: number) => {
      const element = scrollerRef.current;
      if (!element) return;
      const viewport = element.clientWidth;
      if (viewport <= 0) return;
      const at = x + GUTTER;
      const left = element.scrollLeft;
      if (at < left || at > left + viewport - 24) {
        scrollLanes(Math.max(0, at - viewport * 0.1));
      }
    },
    [scrollLanes],
  );

  // --- Trim draft, playhead and keys ------------------------------------------------------

  const [draft, setDraft] = useState<TrimInterval | null>(null);
  const shown = draft ?? trim;

  function pointerTime(clientX: number): number {
    const rect = lanesRef.current?.getBoundingClientRect();
    return xToTime(rect ? clientX - rect.left : 0, view);
  }

  /** The playhead now: the lead video's while it plays. */
  function currentTime(): number {
    if (props.playing && props.lead) {
      return props.mediaStartS + props.lead.currentTime;
    }
    return playheadS;
  }

  function seek(timeS: number) {
    props.onSeek(clamp(timeS, span.startS, span.endS));
  }

  function commit(next: TrimInterval) {
    if (next.startS === trim.startS && next.endS === trim.endS) return;
    // The user is working on the clip: the view stays where it is from now on.
    placedByUser.current = true;
    props.onTrim(next);
  }

  function changeDraft(next: TrimInterval | null) {
    if (next !== null) placedByUser.current = true;
    setDraft(next);
  }

  function markIn() {
    if (!locked) commit(setInAt(trim, currentTime(), trimBounds));
  }

  function markOut() {
    if (!locked) commit(setOutAt(trim, currentTime(), trimBounds));
  }

  // The window's keys reach the latest handlers through a ref, updated after each render.
  const keys = useRef<{
    togglePlay: () => void;
    seekBy: (deltaS: number) => void;
    markIn: () => void;
    markOut: () => void;
    playable: boolean;
  } | null>(null);
  useEffect(() => {
    keys.current = {
      togglePlay: props.onTogglePlay,
      seekBy: (deltaS) => seek(currentTime() + deltaS),
      markIn,
      markOut,
      playable: props.playable,
    };
  });
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const handlers = keys.current;
      if (!handlers || event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (ownsKeys(event.target)) return;
      switch (event.key) {
        case " ":
          if (pressesOnSpace(event.target) || !handlers.playable) return;
          event.preventDefault();
          if (!event.repeat) handlers.togglePlay();
          return;
        case "ArrowLeft":
        case "ArrowRight": {
          event.preventDefault();
          const step = event.shiftKey ? 1 : FRAME_S;
          handlers.seekBy(event.key === "ArrowLeft" ? -step : step);
          return;
        }
        case "i":
        case "I":
          event.preventDefault();
          if (!event.repeat) handlers.markIn();
          return;
        case "o":
        case "O":
          event.preventDefault();
          if (!event.repeat) handlers.markOut();
          return;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Scrubbing: a mouse or pen drags the playhead anywhere; a finger drags it on the ruler and
  // taps it on the lanes, where a swipe scrolls instead.
  const scrub = useRef<{
    pointerId: number;
    tapOnly: boolean;
    startX: number;
  } | null>(null);

  function beginScrub(event: PointerEvent<HTMLDivElement>, onRuler: boolean) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const tapOnly = event.pointerType === "touch" && !onRuler;
    scrub.current = {
      pointerId: event.pointerId,
      tapOnly,
      startX: event.clientX,
    };
    if (tapOnly) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Without capture, moves over the lanes still scrub.
    }
    seek(pointerTime(event.clientX));
  }

  function moveScrub(event: PointerEvent<HTMLDivElement>) {
    const current = scrub.current;
    if (!current || current.pointerId !== event.pointerId || current.tapOnly) {
      return;
    }
    seek(pointerTime(event.clientX));
  }

  function endScrub(event: PointerEvent<HTMLDivElement>) {
    const current = scrub.current;
    if (!current || current.pointerId !== event.pointerId) return;
    scrub.current = null;
    if (
      current.tapOnly &&
      Math.abs(event.clientX - current.startX) < TAP_SLOP_PX
    ) {
      seek(pointerTime(event.clientX));
    }
  }

  function cancelScrub(event: PointerEvent<HTMLDivElement>) {
    if (scrub.current?.pointerId === event.pointerId) scrub.current = null;
  }

  function rulerKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const at = currentTime();
    const step = event.shiftKey ? 1 : FRAME_S;
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = at - step;
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = at + step;
        break;
      case "PageDown":
        next = at - 1;
        break;
      case "PageUp":
        next = at + 1;
        break;
      case "Home":
        next = span.startS;
        break;
      case "End":
        next = span.endS;
        break;
      default:
        return;
    }
    event.preventDefault();
    seek(next);
  }

  // --- Lanes ------------------------------------------------------------------------------

  const ticks = useMemo(() => rulerTicks(view), [view]);
  const tickPath = ticks
    .map((tick) => {
      const x = Math.round(timeToX(tick.timeS, view)) + 0.5;
      return `M${x} ${tick.major ? 15 : 19}V${RULER_H - 1}`;
    })
    .join("");

  const spanS = span.endS - span.startS;
  const wave = useMemo(
    () =>
      timeline && lanesReady
        ? waveformPath(timeline.waveform, timeline.step_s, spanS)
        : null,
    [timeline, lanesReady, spanS],
  );
  const chat = useMemo(
    () =>
      timeline && lanesReady
        ? chatPaths(timeline.chat, timeline.step_s, spanS)
        : [],
    [timeline, lanesReady, spanS],
  );

  const filmstrip: Filmstrip | null =
    data.status === "idle" || data.status === "loading"
      ? null
      : timeline?.status === "ready"
        ? timeline.filmstrip
        : NO_FILMSTRIP;
  const spriteUrl =
    filmstrip?.status === "ready" && filmstrip.url
      ? getApiClient().resolveUrl(filmstrip.url)
      : null;
  let filmNote: string | null = null;
  if (data.status === "failed") {
    filmNote = data.message;
  } else if (timeline && timeline.status !== "ready") {
    filmNote = timeline.message ?? "The timeline isn't available here.";
  } else if (filmstrip?.status === "unavailable") {
    filmNote = filmstrip.message ?? "There are no frames for this clip.";
  }

  const left = clamp(timeToX(shown.startS, view), 0, width);
  const right = clamp(timeToX(shown.endS, view), left, width);
  const dim = (
    <>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 bg-black/60"
        style={{ width: left }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 bg-black/60"
        style={{ left: right, width: Math.max(0, width - right) }}
      />
    </>
  );
  const lanesLoading = data.status === "idle" || data.status === "loading";
  // Where the export's picture switches framing, inside what the lanes show.
  const switches = framingSwitches(props.parts).filter(
    (change) => change.atS > span.startS && change.atS < span.endS,
  );

  return (
    <section
      aria-label="Timeline"
      data-testid="editor-timeline"
      className="border-t border-border-subtle bg-surface-canvas select-none"
    >
      <div
        role="group"
        aria-label="Timeline controls"
        className="grid h-11 grid-cols-[1fr_auto_1fr] items-center gap-2 px-2 sm:px-4"
      >
        <div className="flex min-w-0 items-center gap-0.5">
          <IconButton
            label="Set start to playhead"
            aria-keyshortcuts="I"
            onClick={markIn}
            disabled={locked}
            aria-describedby={locked ? props.statusId : undefined}
          >
            <MarkInIcon />
          </IconButton>
          <IconButton
            label="Set end to playhead"
            aria-keyshortcuts="O"
            onClick={markOut}
            disabled={locked}
            aria-describedby={locked ? props.statusId : undefined}
          >
            <MarkOutIcon />
          </IconButton>
        </div>
        <div className="flex items-center gap-2">
          <IconButton
            label={props.playing ? "Pause" : "Play selection"}
            variant="strong"
            aria-keyshortcuts="Space"
            onClick={props.onTogglePlay}
            disabled={!props.playable}
          >
            {props.playing ? <PauseIcon /> : <PlayIcon />}
          </IconButton>
          <TimeReadout
            startS={shown.startS}
            endS={shown.endS}
            lead={props.lead}
            mediaStartS={props.mediaStartS}
            playing={props.playing}
            playheadS={playheadS}
          />
        </div>
        <div className="flex min-w-0 items-center justify-end gap-1">
          <IconButton
            label="Zoom out"
            size="sm"
            className="max-sm:hidden"
            onClick={() => changeZoom(zoomValue - ZOOM_STEP)}
            disabled={zoomValue <= 0}
          >
            <ZoomOutIcon />
          </IconButton>
          <input
            type="range"
            aria-label="Zoom"
            min={0}
            max={SLIDER_STEPS}
            step={1}
            value={Math.round(zoomValue * SLIDER_STEPS)}
            onChange={(event) =>
              changeZoom(Number(event.target.value) / SLIDER_STEPS)
            }
            className="h-1 w-16 min-w-0 cursor-pointer accent-white sm:w-28"
          />
          <IconButton
            label="Zoom in"
            size="sm"
            className="max-sm:hidden"
            onClick={() => changeZoom(zoomValue + ZOOM_STEP)}
            disabled={zoomValue >= 1}
          >
            <ZoomInIcon />
          </IconButton>
          <Button variant="ghost" size="sm" onClick={() => changeZoom(0)}>
            Fit
          </Button>
        </div>
      </div>

      {/* Positions the phone's status line over the ruler. */}
      <div className="relative">
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          data-testid="timeline-scroller"
          className="[scrollbar-width:thin] overflow-x-auto overflow-y-hidden pb-3 sm:pb-5"
        >
          {/* Isolated: the playhead's and trim range's z-indices stay under the phone's sheets. */}
          <div
            ref={lanesRef}
            className="relative isolate"
            style={{
              width,
              height: LANES_H,
              marginLeft: GUTTER,
              marginRight: GUTTER,
            }}
            data-zoom={zoomValue.toFixed(3)}
            data-px-per-s={pxPerS.toFixed(3)}
          >
            {/* Ruler: VOD time; the clip's original edges marked in violet. */}
            <div
              role="slider"
              tabIndex={0}
              aria-label="Playhead"
              aria-orientation="horizontal"
              aria-valuemin={round(span.startS)}
              aria-valuemax={round(span.endS)}
              aria-valuenow={round(clamp(playheadS, span.startS, span.endS))}
              aria-valuetext={formatEdgeTime(playheadS)}
              data-testid="timeline-ruler"
              onPointerDown={(event) => beginScrub(event, true)}
              onPointerMove={moveScrub}
              onPointerUp={endScrub}
              onPointerCancel={cancelScrub}
              onKeyDown={rulerKeyDown}
              className="absolute top-0 left-0 cursor-pointer touch-none rounded-control focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"
              style={{ width, height: RULER_H }}
            >
              <svg
                aria-hidden="true"
                width={width}
                height={RULER_H}
                className="absolute inset-0 text-ink-tertiary"
              >
                <path d={tickPath} stroke="currentColor" strokeWidth={1} />
              </svg>
              <RulerLabels
                ticks={ticks}
                view={view}
                scrollerRef={scrollerRef}
                viewportPx={viewportPx}
                gutterPx={GUTTER}
              />
              {[clip.start_s, clip.end_s].map((edgeS) =>
                edgeS >= span.startS && edgeS <= span.endS ? (
                  <span
                    key={edgeS}
                    aria-hidden="true"
                    data-testid="timeline-original-edge"
                    className="absolute bottom-0 -ml-px h-2 w-0.5 rounded-full bg-accent"
                    style={{ left: timeToX(edgeS, view) }}
                  />
                ) : null,
              )}
            </div>

            {/* The chip, the filmstrip and the data lanes: click (or drag) to move the playhead. */}
            <div
              data-testid="timeline-lanes"
              onPointerDown={(event) => beginScrub(event, false)}
              onPointerMove={moveScrub}
              onPointerUp={endScrub}
              onPointerCancel={cancelScrub}
              className="absolute left-0 cursor-pointer"
              style={{ top: CHIP_TOP, width, height: LANES_H - CHIP_TOP }}
            >
              <div
                aria-hidden="true"
                data-testid="timeline-clip-chip"
                className="absolute top-0 flex items-center overflow-hidden rounded-[6px] bg-accent-soft px-2 text-2xs font-medium text-accent-soft-ink"
                style={{
                  left,
                  width: Math.max(0, right - left),
                  height: CHIP_H,
                }}
              >
                <span className="truncate">
                  <span className="tabular-nums">#{clip.rank}</span>{" "}
                  {clip.title}
                </span>
              </div>

              {/* Where the export switches framing (a clip framed in parts): a dashed line
                  through the frames (a little past them, clear of the chip's title), under the
                  trim handles and the playhead. */}
              {switches.map((change) => (
                <span
                  key={change.atS}
                  aria-hidden="true"
                  data-testid="timeline-framing-switch"
                  title={`The clip switches to ${change.shows} here`}
                  className="absolute z-10 flex w-2.5 -translate-x-1/2 justify-center"
                  style={{
                    left: timeToX(change.atS, view),
                    top: FILM_TOP - CHIP_TOP - GAP,
                    height: FILM_H + 2 * GAP,
                  }}
                >
                  <span className="h-full border-l-2 border-dashed border-white drop-shadow-[0_0_1px_rgb(0_0_0)]" />
                </span>
              ))}

              <div
                className="absolute left-0"
                style={{ top: FILM_TOP - CHIP_TOP }}
              >
                <FilmstripLane
                  filmstrip={filmstrip}
                  spriteUrl={spriteUrl}
                  view={view}
                  width={width}
                  height={FILM_H}
                />
                <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-control">
                  {dim}
                </div>
                {filmNote !== null ? (
                  // Why the filmstrip has no frames: inside the trimmed range, between its grab
                  // bars, where the frames would be.
                  <div
                    className="pointer-events-none absolute top-0 flex items-center justify-center px-1"
                    style={{
                      left: left + GRAB_BAR_W,
                      width: Math.max(0, right - left - 2 * GRAB_BAR_W),
                      height: FILM_H,
                    }}
                  >
                    <p
                      data-testid="filmstrip-note"
                      title={filmNote}
                      className="min-w-0 truncate text-2xs text-ink-tertiary"
                    >
                      {filmNote}
                    </p>
                  </div>
                ) : null}
                <TrimRange
                  trim={trim}
                  shown={shown}
                  bounds={trimBounds}
                  view={view}
                  height={FILM_H}
                  snapTargets={[clip.start_s, clip.end_s]}
                  locked={locked}
                  statusId={props.statusId}
                  pointerTime={pointerTime}
                  onDraft={changeDraft}
                  onCommit={commit}
                  onSeek={seek}
                />
              </div>

              <div
                data-testid="timeline-waveform"
                className={`absolute left-0 overflow-clip rounded-control bg-surface-panel ${
                  lanesLoading ? "motion-safe:animate-pulse" : ""
                }`}
                style={{ top: WAVE_TOP - CHIP_TOP, width, height: WAVE_H }}
              >
                {wave ? (
                  <svg
                    aria-hidden="true"
                    viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
                    preserveAspectRatio="none"
                    className="absolute inset-0 size-full"
                  >
                    <path d={wave} fill="var(--color-loudness)" />
                  </svg>
                ) : lanesReady ? (
                  <LaneNote>No audio</LaneNote>
                ) : null}
                {dim}
              </div>

              <div
                data-testid="timeline-chat"
                className={`absolute left-0 overflow-clip rounded-control bg-surface-panel ${
                  lanesLoading ? "motion-safe:animate-pulse" : ""
                }`}
                style={{ top: CHAT_TOP - CHIP_TOP, width, height: CHAT_H }}
              >
                {chat.length > 0 ? (
                  <svg
                    aria-hidden="true"
                    viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
                    preserveAspectRatio="none"
                    className="absolute inset-0 size-full"
                  >
                    {chat.map((path, index) => (
                      <path
                        key={index}
                        d={path}
                        fill="var(--color-signal)"
                        fillOpacity={0.85}
                      />
                    ))}
                  </svg>
                ) : lanesReady ? (
                  <LaneNote>
                    {timeline?.chat
                      ? "No chat measured here"
                      : "No chat replay"}
                  </LaneNote>
                ) : null}
                {dim}
              </div>
            </div>

            <PlayheadLine
              view={view}
              top={PLAYHEAD_TOP}
              height={LANES_H - PLAYHEAD_TOP}
              onFollow={followPlayhead}
              lead={props.lead}
              mediaStartS={props.mediaStartS}
              playing={props.playing}
              playheadS={playheadS}
            />
          </div>
        </div>

        {switches.length > 0 ? (
          <p className="sr-only" data-testid="timeline-framing-switches">
            {switches
              .map(
                (change) =>
                  `At ${formatEdgeTime(change.atS)} the clip switches to ${change.shows}.`,
              )
              .join(" ")}
          </p>
        ) : null}

        {locked || props.validationError ? (
          // Why the handles are locked, or what's wrong with the trim: under the lanes, and on a
          // phone over the ruler (the bar along the bottom leaves no room under them).
          <div
            data-testid="timeline-status"
            className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 pb-2 text-sm max-sm:pointer-events-none max-sm:absolute max-sm:inset-x-0 max-sm:top-0 max-sm:h-6 max-sm:flex-nowrap max-sm:justify-center max-sm:px-3 max-sm:pb-0"
          >
            {locked ? (
              <p
                id={props.statusId}
                role="status"
                title={props.lockMessage}
                className={`text-ink-tertiary ${PHONE_STATUS}`}
              >
                {props.lockMessage}
              </p>
            ) : null}
            {props.validationError ? (
              <p
                role="alert"
                title={props.validationError}
                className={`text-status-warning ${PHONE_STATUS}`}
              >
                {props.validationError}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** On a phone a status line is one line over the ruler, on the timeline's own background. */
const PHONE_STATUS =
  "max-sm:min-w-0 max-sm:truncate max-sm:rounded-pill max-sm:bg-surface-canvas max-sm:px-2";

/** A quiet word inside an empty lane, kept in view while the lanes scroll. */
function LaneNote({ children }: { children: string }) {
  return (
    <p className="sticky left-0 flex h-full w-max items-center px-3 text-2xs text-ink-tertiary">
      {children}
    </p>
  );
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
