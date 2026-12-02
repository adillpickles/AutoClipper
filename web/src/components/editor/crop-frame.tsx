"use client";

import {
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";

import type { Rect } from "@/lib/api/types";
import {
  CORNERS,
  keyboardChange,
  moveRect,
  rectPlacement,
  resizeRect,
  sourceAspect,
  type BoxShape,
  type Corner,
  type SourceSize,
} from "@/lib/crop";

import { FollowerVideo } from "./follower-video";

export interface CropBoxSpec {
  id: "main" | "facecam";
  /** What the box picks: "Gameplay", "Facecam", "Frame", "Screen". */
  label: string;
  rect: Rect;
  shape: BoxShape;
}

const CORNER_CLASS: Record<Corner, string> = {
  nw: "top-0 left-0 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize",
  ne: "top-0 right-0 translate-x-1/2 -translate-y-1/2 cursor-nesw-resize",
  sw: "bottom-0 left-0 -translate-x-1/2 translate-y-1/2 cursor-nesw-resize",
  se: "right-0 bottom-0 translate-x-1/2 translate-y-1/2 cursor-nwse-resize",
};

const CORNER_NAME: Record<Corner, string> = {
  nw: "top-left",
  ne: "top-right",
  sw: "bottom-left",
  se: "bottom-right",
};

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/** "Gameplay box: 27% from the left, 0% from the top, 49% wide, 100% tall." */
export function describeBox(label: string, rect: Rect): string {
  return `${label} box: ${percent(rect.x)} from the left, ${percent(rect.y)} from the top, ${percent(rect.w)} wide, ${percent(rect.h)} tall.`;
}

type Drag =
  | {
      kind: "move";
      pointerId: number;
      start: { x: number; y: number };
      rect: Rect;
    }
  | {
      kind: "resize";
      pointerId: number;
      corner: Corner;
      /** From the pointer to the exact corner when the drag began. */
      offset: { x: number; y: number };
      rect: Rect;
    };

function cornerPoint(rect: Rect, corner: Corner): { x: number; y: number } {
  return {
    x: corner === "ne" || corner === "se" ? rect.x + rect.w : rect.x,
    y: corner === "sw" || corner === "se" ? rect.y + rect.h : rect.y,
  };
}

function CropBox({
  box,
  frameRef,
  hintId,
  raised,
  onChange,
  onKeyboardChange,
  onFocusChange,
}: {
  box: CropBoxSpec;
  frameRef: RefObject<HTMLDivElement | null>;
  hintId: string;
  /** The box with focus: its corner handles are drawn above the other box's. */
  raised: boolean;
  onChange: (rect: Rect) => void;
  onKeyboardChange: (rect: Rect) => void;
  onFocusChange: (focused: boolean) => void;
}) {
  const drag = useRef<Drag | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  function pointIn(event: PointerEvent<HTMLElement>): { x: number; y: number } {
    const frame = frameRef.current?.getBoundingClientRect();
    if (!frame || frame.width === 0 || frame.height === 0)
      return { x: 0, y: 0 };
    return {
      x: (event.clientX - frame.left) / frame.width,
      y: (event.clientY - frame.top) / frame.height,
    };
  }

  function begin(event: PointerEvent<HTMLElement>, corner: Corner | null) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    bodyRef.current?.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is a nicety: moves over the box still arrive without it.
    }
    const point = pointIn(event);
    if (corner) {
      const exact = cornerPoint(box.rect, corner);
      drag.current = {
        kind: "resize",
        pointerId: event.pointerId,
        corner,
        offset: { x: exact.x - point.x, y: exact.y - point.y },
        rect: box.rect,
      };
    } else {
      drag.current = {
        kind: "move",
        pointerId: event.pointerId,
        start: point,
        rect: box.rect,
      };
    }
    setDragging(true);
  }

  function move(event: PointerEvent<HTMLElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const point = pointIn(event);
    if (current.kind === "move") {
      onChange(
        moveRect(
          current.rect,
          point.x - current.start.x,
          point.y - current.start.y,
        ),
      );
    } else {
      onChange(
        resizeRect(
          current.rect,
          current.corner,
          { x: point.x + current.offset.x, y: point.y + current.offset.y },
          box.shape,
        ),
      );
    }
  }

  function end(event: PointerEvent<HTMLElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = keyboardChange(box.rect, event.key, event.shiftKey, box.shape);
    if (!next) return;
    event.preventDefault();
    onKeyboardChange(next);
  }

  const dragEvents = {
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
  };

  return (
    <>
      <div
        ref={bodyRef}
        data-crop-box={box.id}
        data-testid={`crop-box-${box.id}`}
        role="group"
        aria-roledescription="crop box"
        aria-label={`${box.label} box`}
        aria-describedby={hintId}
        tabIndex={0}
        onPointerDown={(event) => begin(event, null)}
        {...dragEvents}
        onKeyDown={handleKeyDown}
        onFocus={() => onFocusChange(true)}
        onBlur={() => onFocusChange(false)}
        className={`group absolute touch-none outline-none ${
          dragging ? "cursor-grabbing" : "cursor-grab"
        } ${box.id === "facecam" ? "z-20" : "z-10"}`}
        style={rectPlacement(box.rect)}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 border-[1.5px] border-white group-focus-visible:border-accent group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-focus-ring"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1.5 left-1.5 rounded-[5px] bg-black/65 px-1.5 py-0.5 text-2xs font-medium text-white"
        >
          {box.label}
        </span>
      </div>
      {/* The corner handles sit in their own layer above both boxes, the focused box's on top,
          so a corner stays reachable where the boxes meet (as they do on a phone) while each
          box's body keeps its place. */}
      <div
        aria-hidden="true"
        data-crop-handles={box.id}
        {...dragEvents}
        className={`pointer-events-none absolute ${raised ? "z-40" : "z-30"}`}
        style={rectPlacement(box.rect)}
      >
        {CORNERS.map((corner) => (
          <span
            key={corner}
            data-corner={corner}
            title={`Resize from the ${CORNER_NAME[corner]} corner`}
            onPointerDown={(event) => begin(event, corner)}
            className={`pointer-events-auto absolute flex size-8 touch-none items-center justify-center sm:size-6 ${CORNER_CLASS[corner]}`}
          >
            <span className="size-3 rounded-full border border-black/40 bg-white" />
          </span>
        ))}
      </div>
    </>
  );
}

/**
 * Crop mode: the whole source frame with the layout's boxes on it. Each box drags by its body
 * and resizes from its white corner handles, by mouse, touch or pen; the outside is dimmed.
 * With a box focused, arrow keys move it by 1 % (5 % with Shift) and + and − resize it. A box
 * keeps its shape rule (`CropBoxSpec.shape`) and never leaves the frame.
 */
export function CropFrame({
  lead,
  src,
  pending = false,
  source,
  boxes,
  onChange,
  className = "",
  style,
}: {
  lead: HTMLVideoElement | null;
  src: string | null;
  /** The preview is still being prepared or loaded (no `src` yet): a placeholder, not black. */
  pending?: boolean;
  source: SourceSize | null;
  boxes: readonly CropBoxSpec[];
  onChange: (id: CropBoxSpec["id"], rect: Rect) => void;
  className?: string;
  style?: CSSProperties;
}) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const hintId = useId();
  const maskId = `crop-mask-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [announcement, setAnnouncement] = useState("");
  // The focused box (the one last touched or tabbed to) draws its corner handles on top.
  const [focusedId, setFocusedId] = useState<CropBoxSpec["id"] | null>(null);
  // The source frame's video until it has a frame, and before there's one to load while the
  // preview is prepared: a placeholder, not a black box (a slow preview can take a while).
  const [frameFor, setFrameFor] = useState<string | null>(null);
  const loading = src !== null ? lead !== null && frameFor !== src : pending;

  return (
    <div
      ref={frameRef}
      data-testid="crop-frame"
      // `isolate` keeps the boxes' and handles' z-indices inside the frame (under the top bar).
      className={`relative isolate shrink-0 select-none ${className}`}
      style={{ aspectRatio: String(sourceAspect(source)), ...style }}
    >
      <div className="absolute inset-0 overflow-hidden rounded-control bg-surface-media">
        {src && lead ? (
          <FollowerVideo
            lead={lead}
            src={src}
            onFrame={() => setFrameFor(src)}
            className="absolute inset-0 size-full object-fill"
          />
        ) : null}
        {loading ? (
          <div
            aria-hidden="true"
            data-testid="crop-frame-loading"
            className="absolute inset-0 bg-surface-control motion-safe:animate-pulse"
          />
        ) : null}
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 size-full"
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
        >
          <defs>
            <mask id={maskId}>
              <rect width="1" height="1" fill="white" />
              {boxes.map((box) => (
                <rect
                  key={box.id}
                  x={box.rect.x}
                  y={box.rect.y}
                  width={box.rect.w}
                  height={box.rect.h}
                  fill="black"
                />
              ))}
            </mask>
          </defs>
          <rect
            width="1"
            height="1"
            fill="black"
            fillOpacity="0.6"
            mask={`url(#${maskId})`}
          />
        </svg>
      </div>
      {boxes.map((box) => (
        <CropBox
          key={box.id}
          box={box}
          frameRef={frameRef}
          hintId={hintId}
          raised={focusedId === box.id}
          onFocusChange={(focused) =>
            setFocusedId((current) =>
              focused ? box.id : current === box.id ? null : current,
            )
          }
          onChange={(rect) => onChange(box.id, rect)}
          onKeyboardChange={(rect) => {
            onChange(box.id, rect);
            setAnnouncement(describeBox(box.label, rect));
          }}
        />
      ))}
      <p id={hintId} className="sr-only">
        Drag to move, or drag a corner to resize. Arrow keys move the box, Shift
        moves it further, plus and minus resize it.
      </p>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}
