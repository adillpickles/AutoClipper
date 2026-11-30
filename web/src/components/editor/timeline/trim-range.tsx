"use client";

// The trimmed range on the filmstrip (#272): a white rounded outline with a grab bar inside each
// end, drawn over the playhead. The ends are sliders: drag them (mouse, pen or touch) within the export bounds, snapping
// to the clip's original edges, or focus one and use the arrow keys (0.1 s, Shift 1 s, the
// trim's resolution) and Home/End.

import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import type { TrimBounds, TrimInterval } from "@/lib/trim";
import { useMediaQuery } from "@/lib/use-media-query";

import {
  clamp,
  dragEdge,
  edgeLimits,
  formatEdgeTime,
  moveEdgeTo,
  SNAP_PX,
  stepEdge,
  timeToX,
  type Edge,
  type View,
} from "./geometry";

/** A handle's hit area reaches this far outside the outline… */
const OUTER_PX = { fine: 10, coarse: 18 };
/** …and this far inside it (at most half the range, so the two never swap). */
const INNER_PX = { fine: 14, coarse: 22 };

const LABEL: Record<Edge, string> = { start: "Clip start", end: "Clip end" };

interface Drag {
  edge: Edge;
  pointerId: number;
  /** The trim when the drag began: the other edge stays where it was. */
  origin: TrimInterval;
  /** Where on the handle it was grabbed, so the edge doesn't jump to the pointer. */
  offsetS: number;
  latest: TrimInterval;
}

export function TrimRange({
  trim,
  shown,
  bounds,
  view,
  height,
  snapTargets,
  locked,
  statusId,
  pointerTime,
  onDraft,
  onCommit,
  onSeek,
}: {
  /** The committed trim. */
  trim: TrimInterval;
  /** What's drawn: the trim, or the draft while a handle is dragged. */
  shown: TrimInterval;
  bounds: TrimBounds;
  view: View;
  height: number;
  /** The clip's original edges. */
  snapTargets: readonly number[];
  locked: boolean;
  statusId: string;
  /** VOD time under a viewport x. */
  pointerTime: (clientX: number) => number;
  onDraft: (draft: TrimInterval | null) => void;
  onCommit: (next: TrimInterval) => void;
  onSeek: (timeS: number) => void;
}) {
  const coarse = useMediaQuery("(pointer: coarse)");
  const drag = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState<{
    edge: Edge;
    snapped: boolean;
  } | null>(null);

  const width = Math.max(0, timeToX(view.endS, view));
  const left = clamp(timeToX(shown.startS, view), 0, width);
  const right = clamp(timeToX(shown.endS, view), left, width);
  const rangeWidth = right - left;
  const outer = coarse ? OUTER_PX.coarse : OUTER_PX.fine;
  const inner = Math.max(
    4,
    Math.min(coarse ? INNER_PX.coarse : INNER_PX.fine, rangeWidth / 2),
  );

  function begin(event: PointerEvent<HTMLDivElement>, edge: Edge) {
    event.stopPropagation();
    if (locked) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Capture is a nicety: moves over the handle still arrive without it.
    }
    const edgeS = edge === "start" ? trim.startS : trim.endS;
    drag.current = {
      edge,
      pointerId: event.pointerId,
      origin: trim,
      offsetS: edgeS - pointerTime(event.clientX),
      latest: trim,
    };
    setDragging({ edge, snapped: false });
    onDraft(trim);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const { trim: next, snapped } = dragEdge(
      current.origin,
      current.edge,
      pointerTime(event.clientX) + current.offsetS,
      bounds,
      snapTargets,
      SNAP_PX / view.pxPerS,
    );
    current.latest = next;
    setDragging({ edge: current.edge, snapped });
    onDraft(next);
    onSeek(current.edge === "start" ? next.startS : next.endS);
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(null);
    onDraft(null);
    onCommit(current.latest);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>, edge: Edge) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = event.shiftKey ? 1 : 0.1;
    const [low, high] = edgeLimits(trim, edge, bounds);
    let next: TrimInterval | null = null;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = stepEdge(trim, edge, -step, bounds);
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = stepEdge(trim, edge, step, bounds);
        break;
      case "PageDown":
        next = stepEdge(trim, edge, -1, bounds);
        break;
      case "PageUp":
        next = stepEdge(trim, edge, 1, bounds);
        break;
      case "Home":
        next = moveEdgeTo(trim, edge, low, bounds);
        break;
      case "End":
        next = moveEdgeTo(trim, edge, high, bounds);
        break;
      default:
        return;
    }
    // Handled even while locked, so the arrows don't fall through to the playhead.
    event.preventDefault();
    if (locked || next === null) return;
    if (next.startS === trim.startS && next.endS === trim.endS) return;
    onCommit(next);
    onSeek(edge === "start" ? next.startS : next.endS);
  }

  function handle(edge: Edge) {
    const edgeS = edge === "start" ? shown.startS : shown.endS;
    const [low, high] = edgeLimits(trim, edge, bounds);
    const hitLeft = edge === "start" ? left - outer : right - inner;
    const active = dragging?.edge === edge;
    return (
      <div
        key={edge}
        role="slider"
        tabIndex={0}
        aria-label={LABEL[edge]}
        aria-orientation="horizontal"
        aria-valuemin={round(low)}
        aria-valuemax={round(high)}
        aria-valuenow={round(edgeS)}
        aria-valuetext={formatEdgeTime(edgeS)}
        aria-disabled={locked || undefined}
        aria-describedby={locked ? statusId : undefined}
        data-testid={`trim-handle-${edge}`}
        onPointerDown={(event) => begin(event, edge)}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
        onKeyDown={(event) => handleKeyDown(event, edge)}
        className={`pointer-events-auto absolute inset-y-0 z-20 touch-none rounded-control ${FOCUS_RING} ${
          locked ? "cursor-not-allowed" : "cursor-ew-resize"
        }`}
        style={{ left: hitLeft, width: inner + outer }}
      >
        {active ? (
          <span
            className={`absolute -top-7 rounded-control border bg-surface-elevated px-1.5 py-0.5 text-2xs font-medium whitespace-nowrap tabular-nums ${
              dragging.snapped
                ? "border-accent text-accent"
                : "border-border-strong text-ink-primary"
            } ${edge === "start" ? "left-0" : "right-0"}`}
          >
            {formatEdgeTime(edgeS)}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="pointer-events-none absolute top-0 left-0"
      style={{ width, height }}
      data-testid="trim-range"
      data-dragging={dragging?.edge ?? undefined}
    >
      {/* Above the playhead (z-30), so a playhead resting on an edge never hides its grab bar. */}
      <div
        aria-hidden="true"
        data-testid="trim-outline"
        className={`absolute inset-y-0 z-40 rounded-control border-2 ${
          locked ? "border-white/45" : "border-white"
        }`}
        style={{ left, width: rangeWidth }}
      >
        {(["start", "end"] as const).map((edge) => (
          <span
            key={edge}
            className={`absolute inset-y-0 flex w-3 items-center justify-center bg-black/45 ${
              edge === "start"
                ? "left-0 rounded-l-[6px]"
                : "right-0 rounded-r-[6px]"
            }`}
          >
            <span
              className={`h-4 w-[3px] rounded-full ${locked ? "bg-white/45" : "bg-white"}`}
            />
          </span>
        ))}
      </div>
      {handle("start")}
      {handle("end")}
    </div>
  );
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
