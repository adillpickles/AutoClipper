"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import {
  VIEW_H,
  VIEW_W,
  curvePaths,
  drawableActivity,
  normalizeSeries,
} from "@/components/timeline/activity";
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

/** The chat-rate area of an earlier analysis, behind the strip (decorative). */
function ChatActivity({
  activity,
  durationS,
}: {
  activity: Activity | null;
  durationS: number;
}) {
  const paths = useMemo(() => {
    const chat = drawableActivity(activity, durationS).chat;
    if (!activity || !chat) return [];
    return curvePaths(
      normalizeSeries(chat, "chat"),
      activity.step_s,
      durationS,
      { area: true, top: 10 },
    );
  }, [activity, durationS]);
  if (paths.length === 0) return null;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-testid="range-activity"
      viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 size-full"
    >
      {paths.map((d, i) => (
        <path
          key={i}
          d={d}
          className="fill-signal/25 stroke-signal/70"
          strokeWidth={1.25}
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

/**
 * Where an edge's time floats above the strip: over its handle, reaching into the selection, so
 * the two never cover each other and neither leaves the strip.
 */
function bubbleStyle(edge: Edge, pct: number): CSSProperties {
  return edge === "start" ? { left: `${pct}%` } : { right: `${100 - pct}%` };
}

const BUBBLE =
  "absolute bottom-[calc(100%+0.5rem)] inline-flex h-7 items-center rounded-pill border border-border-strong bg-surface-elevated px-2.5 text-sm font-medium text-ink-primary tabular-nums whitespace-nowrap";

/** An edge's time typed in place: Enter or leaving applies it, Escape keeps the old one. */
function EdgeTimeField({
  edge,
  pct,
  valueS,
  onCommit,
  onDone,
}: {
  edge: Edge;
  pct: number;
  valueS: number;
  onCommit: (seconds: number) => void;
  /** Editing ended; `refocus` when it ended from the keyboard, so focus goes back to the handle. */
  onDone: (refocus: boolean) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [text, setText] = useState(() => formatClock(valueS));
  const [invalid, setInvalid] = useState(false);
  const finished = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  function finish(apply: boolean, refocus: boolean) {
    if (finished.current) return;
    if (apply) {
      const seconds = parseClock(text);
      if (seconds === null) {
        // Enter on nonsense keeps the field open to fix it; leaving it drops it.
        if (refocus) {
          setInvalid(true);
          return;
        }
      } else {
        onCommit(seconds);
      }
    }
    finished.current = true;
    onDone(refocus);
  }

  return (
    <input
      ref={inputRef}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      spellCheck={false}
      aria-label={EDGE_NAMES[edge]}
      aria-invalid={invalid || undefined}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        setInvalid(false);
      }}
      onBlur={() => finish(true, false)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true, true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          finish(false, true);
        }
      }}
      style={bubbleStyle(edge, pct)}
      className={`${BUBBLE} z-[5] w-[6.25rem] text-center outline-none focus:border-[var(--tone)] ${
        invalid ? "border-status-failed" : ""
      }`}
    />
  );
}

/**
 * The part of the VOD to analyze, as wide as the cover above it: a strip with two trim handles
 * (sliders: arrows, Page Up/Down, Home/End) and a selection that drags as a whole, drawn over
 * the chat activity of an earlier analysis when there is one. A handle's time floats above it
 * while it's dragged, hovered or focused (both, while the selection moves); double-click a
 * handle or press Enter on it to type a time. Under it, the range in words.
 */
export function RangeStrip({
  durationS,
  draft,
  activity,
  disabled = false,
  onStart,
  onEnd,
  onMove,
}: {
  durationS: number;
  draft: Pick<SetupDraft, "rangeStartS" | "rangeEndS">;
  activity: Activity | null;
  disabled?: boolean;
  onStart: (seconds: number) => void;
  onEnd: (seconds: number) => void;
  onMove: (startS: number) => void;
}) {
  const { rangeStartS: startS, rangeEndS: endS } = draft;
  const stripRef = useRef<HTMLDivElement | null>(null);
  const handleRefs = useRef<Record<Edge, HTMLDivElement | null>>({
    start: null,
    end: null,
  });
  const dragRef = useRef<Drag | null>(null);
  /** What the last press grabbed, for a double-click. */
  const pressRef = useRef<Edge | "move" | null>(null);
  const [dragging, setDragging] = useState<Edge | "move" | null>(null);
  const [focused, setFocused] = useState<Edge | null>(null);
  const [editing, setEditing] = useState<Edge | null>(null);
  const [lastEdge, setLastEdge] = useState<Edge>("end");
  const steps = rangeSteps(durationS);
  const startPct = pctOf(startS, durationS);
  const endPct = pctOf(endS, durationS);
  const ticks = useMemo(() => rulerTicks(durationS, 6), [durationS]);
  const readout = rangeReadout(draft, durationS);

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

  function startEditing(edge: Edge) {
    if (disabled) return;
    setLastEdge(edge);
    setEditing(edge);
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
      editing !== edge &&
      (dragging === edge || focused === edge) &&
      dragging !== "move";
    return (
      <div
        ref={(element) => {
          handleRefs.current[edge] = element;
        }}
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
        {editing !== edge && (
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
        )}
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
          {ticks.slice(1, -1).map((tick) => (
            <span
              key={tick.seconds}
              className="absolute bottom-0 h-2.5 w-px bg-white/20"
              style={{ left: `${tick.pct}%` }}
            />
          ))}
          <ChatActivity activity={activity} durationS={durationS} />
          <span
            className="absolute inset-y-0 left-0 bg-surface-canvas/75"
            style={{ width: `${startPct}%` }}
          />
          <span
            className="absolute inset-y-0 right-0 bg-surface-canvas/75"
            style={{ width: `${100 - endPct}%` }}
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
          style={{ left: `${startPct}%`, right: `${100 - endPct}%` }}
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
        {editing && (
          <EdgeTimeField
            key={editing}
            edge={editing}
            pct={editing === "start" ? startPct : endPct}
            valueS={editing === "start" ? startS : endS}
            onCommit={editing === "start" ? onStart : onEnd}
            onDone={(refocus) => {
              const edge = editing;
              setEditing(null);
              if (refocus) handleRefs.current[edge]?.focus();
            }}
          />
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

      <div className="flex items-center gap-2 text-sm">
        <p className="font-medium text-ink-primary tabular-nums">
          <span className="sr-only">Range: </span>
          {readout.span}
        </p>
        {readout.length && (
          <span className="text-ink-tertiary tabular-nums">
            <span className="sr-only">, </span>
            {readout.length}
          </span>
        )}
        <InfoTip label="About the range">
          Only this part of the stream is analyzed. Drag its ends or the whole
          selection; double-click an end, or press Enter on it, to type a time.
          It has to be at least a minute.
          {activity?.chat &&
            " The amber area is chat activity from the last analysis."}
        </InfoTip>
      </div>
    </div>
  );
}
