"use client";

import {
  useId,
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
  normalizeSeries,
} from "@/components/timeline/activity";
import {
  pctOf,
  rulerTicks,
  timeAtClientX,
} from "@/components/timeline/geometry";
import { inputClasses } from "@/components/ui/input";
import type { Activity } from "@/lib/api/types";
import { formatTime } from "@/lib/format";

import {
  formatClock,
  formatSpan,
  parseClock,
  rangeSteps,
} from "./setup-options";

type Edge = "start" | "end";
type Drag =
  { mode: "start" } | { mode: "end" } | { mode: "move"; offsetS: number };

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
      {
        area: true,
        top: 10,
      },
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

/** A `h:mm:ss` field that applies what was typed on Enter or blur, and reverts nonsense. */
function ClockField({
  label,
  valueS,
  onCommit,
  disabled,
}: {
  label: string;
  valueS: number;
  onCommit: (seconds: number) => void;
  disabled: boolean;
}) {
  const id = useId();
  const [text, setText] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);

  function commit(revert: boolean) {
    if (text === null) return;
    const seconds = parseClock(text);
    if (seconds === null) {
      if (revert) {
        setText(null);
        setInvalid(false);
      } else {
        setInvalid(true);
      }
      return;
    }
    onCommit(seconds);
    setText(null);
    setInvalid(false);
  }

  return (
    <>
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        value={text ?? formatClock(valueS)}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          setText(event.target.value);
          setInvalid(false);
        }}
        onBlur={() => commit(true)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit(false);
          } else if (event.key === "Escape" && text !== null) {
            event.preventDefault();
            setText(null);
            setInvalid(false);
          }
        }}
        className={inputClasses({
          size: "sm",
          fullWidth: false,
          className: "w-[5.5rem] text-center tabular-nums",
        })}
      />
    </>
  );
}

/**
 * The part of the VOD to analyze: a strip with two trim handles (sliders: arrows, Page Up/Down,
 * Home/End) and a selection that drags as a whole, ticks under it, and editable start and end
 * times with the length between them. Draws the chat activity of an earlier analysis when given.
 */
export function RangeStrip({
  durationS,
  startS,
  endS,
  activity,
  disabled = false,
  onStart,
  onEnd,
  onMove,
}: {
  durationS: number;
  startS: number;
  endS: number;
  activity: Activity | null;
  disabled?: boolean;
  onStart: (seconds: number) => void;
  onEnd: (seconds: number) => void;
  onMove: (startS: number) => void;
}) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [lastEdge, setLastEdge] = useState<Edge>("end");
  const steps = rangeSteps(durationS);
  const startPct = pctOf(startS, durationS);
  const endPct = pctOf(endS, durationS);
  const ticks = useMemo(() => rulerTicks(durationS, 6), [durationS]);

  function timeAt(clientX: number): number {
    const strip = stripRef.current;
    if (!strip) return 0;
    return timeAtClientX(clientX, strip.getBoundingClientRect(), durationS);
  }

  function applyDrag(drag: Drag, clientX: number) {
    const at = timeAt(clientX);
    if (drag.mode === "move") onMove(at - drag.offsetS);
    else if (drag.mode === "start") onStart(at);
    else onEnd(at);
  }

  function beginDrag(event: PointerEvent<HTMLElement>, drag: Drag) {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = drag;
    if (drag.mode !== "move") setLastEdge(drag.mode);
    stripRef.current?.setPointerCapture(event.pointerId);
  }

  function handleStripPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0) return;
    // A press outside the selection pulls the nearer edge there and keeps dragging it.
    const at = timeAt(event.clientX);
    const edge: Edge =
      Math.abs(at - startS) <= Math.abs(at - endS) ? "start" : "end";
    beginDrag(event, { mode: edge });
    applyDrag({ mode: edge }, event.clientX);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (dragRef.current) applyDrag(dragRef.current, event.clientX);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    dragRef.current = null;
    if (stripRef.current?.hasPointerCapture(event.pointerId)) {
      stripRef.current.releasePointerCapture(event.pointerId);
    }
  }

  function handleKey(edge: Edge, event: KeyboardEvent<HTMLDivElement>) {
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
    return (
      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={edge === "start" ? "Range start" : "Range end"}
        aria-valuemin={0}
        aria-valuemax={Math.round(durationS)}
        aria-valuenow={Math.round(value)}
        aria-valuetext={formatTime(value)}
        aria-orientation="horizontal"
        aria-disabled={disabled || undefined}
        onKeyDown={(event) => handleKey(edge, event)}
        onPointerDown={(event) => beginDrag(event, { mode: edge })}
        className={`absolute inset-y-0 flex w-3 cursor-ew-resize touch-none items-center justify-center bg-primary outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${
          edge === "start"
            ? "rounded-l-[6px]"
            : "-translate-x-full rounded-r-[6px]"
        } ${lastEdge === edge ? "z-[3]" : "z-[2]"}`}
        style={{ left: `${edge === "start" ? startPct : endPct}%` }}
      >
        <span
          aria-hidden="true"
          className="h-3.5 w-0.5 rounded-full bg-primary-ink/50"
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div
        ref={stripRef}
        data-testid="range-strip"
        onPointerDown={handleStripPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={`relative h-11 touch-none overflow-hidden rounded-[6px] bg-surface-control select-none ${
          disabled ? "opacity-60" : "cursor-pointer"
        }`}
      >
        {ticks.slice(1, -1).map((tick) => (
          <span
            key={tick.seconds}
            aria-hidden="true"
            className="absolute inset-y-0 w-px bg-white/[0.06]"
            style={{ left: `${tick.pct}%` }}
          />
        ))}
        <ChatActivity activity={activity} durationS={durationS} />
        <span
          aria-hidden="true"
          className="absolute inset-y-0 left-0 bg-surface-canvas/70"
          style={{ width: `${startPct}%` }}
        />
        <span
          aria-hidden="true"
          className="absolute inset-y-0 right-0 bg-surface-canvas/70"
          style={{ width: `${100 - endPct}%` }}
        />
        <span
          aria-hidden="true"
          onPointerDown={(event) =>
            beginDrag(event, {
              mode: "move",
              offsetS: timeAt(event.clientX) - startS,
            })
          }
          className={`absolute inset-y-0 z-[1] border-y-2 border-primary ${
            disabled ? "" : "cursor-grab active:cursor-grabbing"
          }`}
          style={{ left: `${startPct}%`, right: `${100 - endPct}%` }}
        />
        {handle("start")}
        {handle("end")}
      </div>

      <div
        aria-hidden="true"
        className="relative h-4 text-2xs text-ink-tertiary tabular-nums"
      >
        {ticks.map((tick, index) => (
          <span
            key={tick.seconds}
            className="absolute top-0 whitespace-nowrap"
            style={{
              left: `${tick.pct}%`,
              transform:
                index === 0
                  ? undefined
                  : index === ticks.length - 1
                    ? "translateX(-100%)"
                    : "translateX(-50%)",
            }}
          >
            {formatTime(tick.seconds)}
          </span>
        ))}
      </div>

      <div className="flex items-center justify-between gap-2">
        <ClockField
          label="Start time"
          valueS={startS}
          onCommit={onStart}
          disabled={disabled}
        />
        <span className="text-sm text-ink-secondary tabular-nums">
          <span className="sr-only">Selected length: </span>
          {formatSpan(endS - startS)}
        </span>
        <ClockField
          label="End time"
          valueS={endS}
          onCommit={onEnd}
          disabled={disabled}
        />
      </div>
    </div>
  );
}
