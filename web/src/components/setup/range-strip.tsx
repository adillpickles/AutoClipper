"use client";

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import {
  VIEW_H,
  VIEW_W,
  curvePaths,
  drawableActivity,
  missingStretches,
  normalizeSeries,
} from "@/components/timeline/activity";
import { ChatGapBands } from "@/components/timeline/activity-curve";
import {
  pctOf,
  rulerTicks,
  timeAtClientX,
} from "@/components/timeline/geometry";
import { InfoTip } from "@/components/ui/info-tip";
import type { Activity } from "@/lib/api/types";
import { MIN_RANGE_S } from "@/lib/api/types";
import { formatTime } from "@/lib/format";

import {
  formatClock,
  parseClock,
  rangeSteps,
  type SetupDraft,
  rangeReadout,
} from "./setup-options";

type Edge = "start" | "end";
/** What a pointer drags, and how far (s) it grabbed from that thing's start, so it doesn't jump. */
type Drag = { mode: Edge | "move"; offsetS: number };

const EDGE_NAMES: Readonly<Record<Edge, string>> = {
  start: "Start time",
  end: "End time",
};

/** How many 16:9 pictures fill a strip of this size without looking stretched. */
function framesFor(width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return 8;
  return Math.min(24, Math.max(3, Math.round(width / height / (16 / 9))));
}

/**
 * Pictures from the whole video, along the strip (decorative). They come from the site itself,
 * so a video nobody analyzed has them too; until they load, or without any, the strip is plain.
 */
function VideoFrames({
  framesUrl,
}: {
  framesUrl: (count: number) => string | null;
}) {
  const boxRef = useRef<HTMLSpanElement | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  // Measured once per video: a resized window stretches the pictures a little.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box) setSrc(framesUrl(framesFor(box.clientWidth, box.clientHeight)));
  }, [framesUrl]);
  return (
    <span ref={boxRef} className="absolute inset-0">
      {src && (
        // A strip made for this spot by the local server: nothing for next/image to resize.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          draggable={false}
          data-testid="range-frames"
          onLoad={() => setShown(src)}
          onError={() => setSrc(null)}
          className={`size-full object-fill transition-opacity duration-300 ${
            shown === src ? "opacity-100" : "opacity-0"
          }`}
        />
      )}
    </span>
  );
}

/**
 * The chat rate of an earlier analysis, or its loudness when there was no chat (most YouTube
 * videos), along the strip. Stretches the chat replay has no data for are hatched, so missing
 * chat never looks like a quiet stretch (decorative).
 */
function PastActivity({
  activity,
  durationS,
}: {
  activity: Activity | null;
  durationS: number;
}) {
  const { paths, kind } = useMemo(() => {
    const { chat, loudness } = drawableActivity(activity, durationS);
    const kind = chat ? "chat" : "loudness";
    const series = chat ?? loudness;
    if (!activity || !series) return { paths: [], kind };
    const paths = curvePaths(
      normalizeSeries(series, kind),
      activity.step_s,
      durationS,
      { area: true, top: 10 },
    );
    return { paths, kind };
  }, [activity, durationS]);
  return (
    <>
      <ChatGapBands activity={activity} durationS={durationS} />
      {paths.length > 0 && (
        <svg
          aria-hidden="true"
          focusable="false"
          data-testid="range-activity"
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 size-full bg-surface-canvas/60"
        >
          {paths.map((d, i) => (
            <path
              key={i}
              d={d}
              className={
                kind === "chat"
                  ? "fill-signal/35 stroke-signal"
                  : "fill-loudness/35 stroke-loudness"
              }
              strokeWidth={1.25}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
      )}
    </>
  );
}

const BUBBLE =
  "absolute bottom-[calc(100%+0.5rem)] inline-flex h-7 items-center rounded-pill border border-border-strong bg-surface-elevated px-2.5 text-sm font-medium text-ink-primary tabular-nums whitespace-nowrap";

/**
 * An edge's time as a field beside the strip, in step with its handle: it shows the handle's
 * time, takes `h:mm:ss`, `mm:ss` or seconds (Enter or leaving applies it, clamped to the VOD;
 * Escape puts the shown time back), and ↑/↓ step it like the handle's arrows.
 */
function EdgeTimeField({
  edge,
  valueS,
  steps,
  disabled,
  inputRef,
  onCommit,
}: {
  edge: Edge;
  valueS: number;
  steps: { small: number; large: number };
  disabled: boolean;
  inputRef: (element: HTMLInputElement | null) => void;
  onCommit: (seconds: number) => void;
}) {
  // What the user is typing, while they type; otherwise the field shows the handle's time.
  const [text, setText] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const shown = text ?? formatClock(valueS);

  function apply(keepTyping: boolean): void {
    if (text === null) return;
    const seconds = parseClock(text);
    if (seconds === null) {
      // Enter on nonsense keeps it to fix; leaving the field drops it.
      if (keepTyping) {
        setInvalid(true);
        return;
      }
    } else {
      onCommit(seconds);
    }
    setText(null);
    setInvalid(false);
  }

  return (
    <input
      ref={inputRef}
      type="text"
      // The text keyboard: a phone's numeric keypad has no ":" (iOS). Enter applies the time.
      inputMode="text"
      enterKeyHint="done"
      autoComplete="off"
      spellCheck={false}
      aria-label={EDGE_NAMES[edge]}
      aria-invalid={invalid || undefined}
      disabled={disabled}
      value={shown}
      onChange={(event) => {
        setText(event.target.value);
        setInvalid(false);
      }}
      onFocus={(event) => event.currentTarget.select()}
      onBlur={() => apply(false)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          apply(true);
        } else if (event.key === "Escape" && text !== null) {
          event.preventDefault();
          event.stopPropagation();
          setText(null);
          setInvalid(false);
        } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          const from = (text !== null ? parseClock(text) : null) ?? valueS;
          const step = event.shiftKey ? steps.large : steps.small;
          onCommit(from + (event.key === "ArrowUp" ? step : -step));
          setText(null);
          setInvalid(false);
        }
      }}
      // 16px text on a phone, so focusing it doesn't zoom the page.
      className={`h-10 w-[6.5rem] rounded-control border bg-surface-control px-2 text-center text-base font-medium text-ink-primary tabular-nums transition-colors outline-none hover:border-border-strong focus:border-[var(--tone)] disabled:opacity-60 sm:h-9 sm:text-sm ${
        invalid ? "border-status-failed" : "border-transparent"
      }`}
    />
  );
}

/**
 * The part of the VOD to analyze, as wide as the cover above it: a strip with two trim handles
 * (sliders: arrows, Page Up/Down, Home/End) and a selection that drags as a whole, drawn over
 * the chat activity of an earlier analysis when there is one. A handle's time floats above it
 * while it's dragged, hovered or focused (both, while the selection moves). Under it, a start
 * and an end time field in step with the handles (double-click a handle or press Enter on it to
 * type there), and the range's length.
 */
export function RangeStrip({
  durationS,
  draft,
  activity,
  disabled = false,
  youtube = false,
  framesUrl,
  onStart,
  onEnd,
  onMove,
}: {
  durationS: number;
  draft: Pick<SetupDraft, "rangeStartS" | "rangeEndS">;
  activity: Activity | null;
  disabled?: boolean;
  /** A YouTube video, which the readout calls a video. */
  youtube?: boolean;
  /** Where that many pictures from the whole video are, side by side; null when nowhere. */
  framesUrl?: (count: number) => string | null;
  onStart: (seconds: number) => void;
  onEnd: (seconds: number) => void;
  onMove: (startS: number) => void;
}) {
  const { rangeStartS: startS, rangeEndS: endS } = draft;
  const stripRef = useRef<HTMLDivElement | null>(null);
  const fieldRefs = useRef<Record<Edge, HTMLInputElement | null>>({
    start: null,
    end: null,
  });
  const dragRef = useRef<Drag | null>(null);
  /** What the last press grabbed, for a double-click. */
  const pressRef = useRef<Edge | "move" | null>(null);
  const [dragging, setDragging] = useState<Edge | "move" | null>(null);
  const [focused, setFocused] = useState<Edge | null>(null);
  const [lastEdge, setLastEdge] = useState<Edge>("end");
  const steps = rangeSteps(durationS);
  const startPct = pctOf(startS, durationS);
  const endPct = pctOf(endS, durationS);
  const ticks = useMemo(() => rulerTicks(durationS, 6), [durationS]);
  const readout = rangeReadout(draft, durationS, youtube);
  const drawn = useMemo(
    () => drawableActivity(activity, durationS),
    [activity, durationS],
  );
  const hasChatGaps = useMemo(
    () =>
      !!activity &&
      missingStretches(drawn.chat, activity.step_s, durationS).length > 0,
    [activity, drawn, durationS],
  );

  function timeAt(clientX: number): number {
    const strip = stripRef.current;
    if (!strip) return 0;
    return timeAtClientX(clientX, strip.getBoundingClientRect(), durationS);
  }

  function applyDrag(drag: Drag, clientX: number) {
    const at = timeAt(clientX) - drag.offsetS;
    if (drag.mode === "move") onMove(at);
    else if (drag.mode === "start") onStart(at);
    else onEnd(at);
  }

  function beginDrag(event: PointerEvent<HTMLElement>, drag: Drag) {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = drag;
    pressRef.current = drag.mode;
    setDragging(drag.mode);
    if (drag.mode !== "move") setLastEdge(drag.mode);
    stripRef.current?.setPointerCapture(event.pointerId);
  }

  function handleStripPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0) return;
    // A press outside the selection pulls the nearer edge there and keeps dragging it.
    const at = timeAt(event.clientX);
    const edge: Edge =
      Math.abs(at - startS) <= Math.abs(at - endS) ? "start" : "end";
    beginDrag(event, { mode: edge, offsetS: 0 });
    applyDrag({ mode: edge, offsetS: 0 }, event.clientX);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (dragRef.current) applyDrag(dragRef.current, event.clientX);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    dragRef.current = null;
    setDragging(null);
    if (stripRef.current?.hasPointerCapture(event.pointerId)) {
      stripRef.current.releasePointerCapture(event.pointerId);
    }
  }

  /** Type an edge's time: its field takes the focus, with the time selected. */
  function startEditing(edge: Edge) {
    if (disabled) return;
    setLastEdge(edge);
    fieldRefs.current[edge]?.focus();
  }

  function handleKey(edge: Edge, event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      startEditing(edge);
      return;
    }
    const value = edge === "start" ? startS : endS;
    const set = edge === "start" ? onStart : onEnd;
    const big = event.shiftKey ? steps.large : steps.small;
    let next: number | null = null;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = value - big;
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = value + big;
        break;
      case "PageDown":
        next = value - steps.large;
        break;
      case "PageUp":
        next = value + steps.large;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = durationS;
        break;
    }
    if (next === null) return;
    event.preventDefault();
    setLastEdge(edge);
    set(next);
  }

  function handle(edge: Edge) {
    const value = edge === "start" ? startS : endS;
    const pct = edge === "start" ? startPct : endPct;
    // Each handle's bounds leave the other at least a minute away (two-thumb slider).
    const [min, max] =
      edge === "start"
        ? [0, Math.max(0, endS - MIN_RANGE_S)]
        : [Math.min(durationS, startS + MIN_RANGE_S), durationS];
    const shown =
      (dragging === edge || focused === edge) && dragging !== "move";
    return (
      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={edge === "start" ? "Range start" : "Range end"}
        aria-valuemin={Math.round(min)}
        aria-valuemax={Math.round(max)}
        aria-valuenow={Math.round(value)}
        aria-valuetext={formatTime(value)}
        aria-orientation="horizontal"
        aria-disabled={disabled || undefined}
        onKeyDown={(event) => handleKey(edge, event)}
        onFocus={() => setFocused(edge)}
        onBlur={() =>
          setFocused((current) => (current === edge ? null : current))
        }
        onPointerDown={(event) =>
          beginDrag(event, {
            mode: edge,
            offsetS: timeAt(event.clientX) - value,
          })
        }
        // No `outline-none` here: in Tailwind 4 it would also hide the focus-visible outline.
        // The strip doesn't clip, so the ring shows outside the handle.
        className={`group/handle absolute inset-y-0 flex w-4 cursor-ew-resize touch-none items-center justify-center bg-[var(--tone)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${
          edge === "start"
            ? "rounded-l-[8px]"
            : "-translate-x-full rounded-r-[8px]"
        } ${lastEdge === edge ? "z-[3]" : "z-[2]"}`}
        style={{ left: `${pct}%` }}
      >
        <span
          aria-hidden="true"
          className="h-5 w-0.5 rounded-full bg-option-ink/45"
        />
        <span
          aria-hidden="true"
          className={`${BUBBLE} pointer-events-none transition-opacity duration-150 ${
            edge === "start" ? "left-0" : "right-0"
          } ${
            shown
              ? "opacity-100"
              : "opacity-0 [@media(hover:hover)]:group-hover/handle:opacity-100"
          }`}
        >
          {formatClock(value)}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div
        ref={stripRef}
        data-testid="range-strip"
        onPointerDown={handleStripPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => {
          const pressed = pressRef.current;
          if (pressed && pressed !== "move") startEditing(pressed);
        }}
        className={`relative h-12 touch-none select-none sm:h-14 ${
          disabled ? "opacity-60" : "cursor-pointer"
        }`}
      >
        {/* The background layer clips to the strip's corners; the handles sit above it. */}
        <div
          aria-hidden="true"
          className="absolute inset-0 overflow-hidden rounded-[8px] bg-surface-control"
        >
          {framesUrl && <VideoFrames framesUrl={framesUrl} />}
          <PastActivity activity={activity} durationS={durationS} />
          {ticks.slice(1, -1).map((tick) => (
            <span
              key={tick.seconds}
              className="absolute bottom-0 h-2.5 w-px bg-white/40"
              style={{ left: `${tick.pct}%` }}
            />
          ))}
          <span
            className="absolute inset-y-0 left-0 bg-surface-canvas/75"
            style={{ width: `calc(${startPct}% + 8px)` }}
          />
          <span
            className="absolute inset-y-0 right-0 bg-surface-canvas/75"
            style={{ width: `calc(${100 - endPct}% + 8px)` }}
          />
        </div>
        <span
          aria-hidden="true"
          onPointerDown={(event) =>
            beginDrag(event, {
              mode: "move",
              offsetS: timeAt(event.clientX) - startS,
            })
          }
          className={`absolute inset-y-0 z-[1] border-y-2 border-[var(--tone)] bg-[color-mix(in_oklab,var(--tone)_7%,transparent)] ${
            disabled ? "" : "cursor-grab active:cursor-grabbing"
          }`}
          // Inset by the handles' corner radius, so its lines end under them instead of sticking
          // out past their rounded corners. The shading beside it reaches as far under them.
          style={{
            left: `calc(${startPct}% + 8px)`,
            right: `calc(${100 - endPct}% + 8px)`,
          }}
        />
        {handle("start")}
        {handle("end")}
        {dragging === "move" && (
          <span
            aria-hidden="true"
            className={`${BUBBLE} pointer-events-none z-[4] -translate-x-1/2`}
            style={{
              left: `clamp(5.5rem, ${(startPct + endPct) / 2}%, calc(100% - 5.5rem))`,
            }}
          >
            {formatClock(startS)} – {formatClock(endS)}
          </span>
        )}
      </div>

      {/* The scale: the times between the ends (the ends are the readout's and the cover's). */}
      <div
        aria-hidden="true"
        className="relative h-4 text-2xs text-ink-tertiary tabular-nums"
      >
        {ticks.slice(1, -1).map((tick) => (
          <span
            key={tick.seconds}
            className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
            style={{ left: `${tick.pct}%` }}
          >
            {formatTime(tick.seconds)}
          </span>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        <div className="flex items-center gap-1.5">
          {(["start", "end"] as const).map((edge, i) => (
            <span key={edge} className="contents">
              {i === 1 && (
                <span aria-hidden="true" className="text-ink-tertiary">
                  –
                </span>
              )}
              <EdgeTimeField
                edge={edge}
                valueS={edge === "start" ? startS : endS}
                steps={steps}
                disabled={disabled}
                inputRef={(element) => {
                  fieldRefs.current[edge] = element;
                }}
                onCommit={(seconds) => {
                  setLastEdge(edge);
                  (edge === "start" ? onStart : onEnd)(seconds);
                }}
              />
            </span>
          ))}
        </div>
        <p
          data-testid="range-readout"
          className={`tabular-nums ${
            readout.length ? "text-ink-tertiary" : "text-ink-secondary"
          }`}
        >
          {readout.length ? (
            <>
              <span className="sr-only">Length </span>
              {readout.length}
            </>
          ) : (
            readout.span
          )}
        </p>
        <InfoTip label="About the range">
          Only this part of the {youtube ? "video" : "stream"} is analyzed. Drag
          its ends or the whole selection, or type the start and end times
          (1:30:00, 90:00 or 5400 all mean an hour and a half in). It has to be
          at least a minute.
          {drawn.chat
            ? " The amber area is chat activity from the last analysis."
            : drawn.loudness &&
              " The blue area is how loud it was, from the last analysis."}
          {hasChatGaps && " Hatched stretches had no chat data."}
        </InfoTip>
      </div>
    </div>
  );
}
