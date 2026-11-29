"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";

// Shared plumbing for the overlays (Tooltip, Popover, Menu). They render in a portal on
// document.body with fixed positioning, so an `overflow: hidden` parent (the sidebar, a media
// tile) never clips them, and they are placed next to their trigger here.

export type FloatingSide = "top" | "bottom" | "left" | "right";
export type FloatingAlign = "start" | "center" | "end";

export interface FloatingPosition {
  top: number;
  left: number;
  side: FloatingSide;
}

const VIEWPORT_MARGIN = 8;

/**
 * Where to put a floating panel of `panel` size next to `anchor`, on `side` (flipped to the
 * opposite side when it doesn't fit) and clamped inside the viewport. Pure, so it's testable.
 */
export function placeFloating(
  anchor: { top: number; left: number; width: number; height: number },
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  side: FloatingSide,
  align: FloatingAlign = "center",
  offset = 8,
): FloatingPosition {
  const fits: Record<FloatingSide, boolean> = {
    bottom:
      anchor.top + anchor.height + offset + panel.height <=
      viewport.height - VIEWPORT_MARGIN,
    top: anchor.top - offset - panel.height >= VIEWPORT_MARGIN,
    right:
      anchor.left + anchor.width + offset + panel.width <=
      viewport.width - VIEWPORT_MARGIN,
    left: anchor.left - offset - panel.width >= VIEWPORT_MARGIN,
  };
  const opposite: Record<FloatingSide, FloatingSide> = {
    bottom: "top",
    top: "bottom",
    right: "left",
    left: "right",
  };
  const finalSide = !fits[side] && fits[opposite[side]] ? opposite[side] : side;

  let top: number;
  let left: number;
  if (finalSide === "bottom" || finalSide === "top") {
    top =
      finalSide === "bottom"
        ? anchor.top + anchor.height + offset
        : anchor.top - offset - panel.height;
    left =
      align === "start"
        ? anchor.left
        : align === "end"
          ? anchor.left + anchor.width - panel.width
          : anchor.left + anchor.width / 2 - panel.width / 2;
  } else {
    left =
      finalSide === "right"
        ? anchor.left + anchor.width + offset
        : anchor.left - offset - panel.width;
    top =
      align === "start"
        ? anchor.top
        : align === "end"
          ? anchor.top + anchor.height - panel.height
          : anchor.top + anchor.height / 2 - panel.height / 2;
  }

  const maxLeft = viewport.width - VIEWPORT_MARGIN - panel.width;
  const maxTop = viewport.height - VIEWPORT_MARGIN - panel.height;
  left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(left, Math.max(VIEWPORT_MARGIN, maxLeft)),
  );
  top = Math.max(
    VIEWPORT_MARGIN,
    Math.min(top, Math.max(VIEWPORT_MARGIN, maxTop)),
  );
  return { top, left, side: finalSide };
}

/**
 * Keeps a floating panel placed next to its anchor while `open`: measures before the first
 * paint and again on scroll and resize. It writes `top`/`left` straight onto the panel and sets
 * `data-placed` once placed (render the panel `invisible data-placed:visible` so the unplaced
 * first frame never shows) and `data-side` to the side it landed on.
 */
export function useFloatingPosition(
  open: boolean,
  anchorRef: { current: Element | null },
  panelRef: { current: HTMLElement | null },
  side: FloatingSide,
  align: FloatingAlign = "center",
  offset = 8,
) {
  useLayoutEffect(() => {
    if (!open) return;
    function update() {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const position = placeFloating(
        anchor.getBoundingClientRect(),
        { width: panel.offsetWidth, height: panel.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        side,
        align,
        offset,
      );
      panel.style.top = `${position.top}px`;
      panel.style.left = `${position.left}px`;
      panel.dataset.side = position.side;
      panel.dataset.placed = "true";
    }
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, anchorRef, panelRef, side, align, offset]);
}

// Open popovers and menus, oldest first. Only the newest one answers Escape and outside
// presses, so an InfoTip inside the setup popover closes on its own without taking the
// popover with it.
const layers: object[] = [];

/**
 * Calls `onDismiss` on Escape and on a pointer press outside every element in `refs`, while
 * this is the topmost open overlay.
 */
export function useDismiss(
  open: boolean,
  refs: { current: Element | null }[],
  onDismiss: (reason: "escape" | "outside") => void,
) {
  const dismissRef = useRef(onDismiss);
  useEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);
  const refsRef = useRef(refs);
  useEffect(() => {
    refsRef.current = refs;
  });

  useEffect(() => {
    if (!open) return;
    const layer = {};
    layers.push(layer);
    const isTop = () => layers[layers.length - 1] === layer;

    function keydown(event: KeyboardEvent) {
      if (event.key === "Escape" && isTop()) {
        // Keep a surrounding Dialog (listening on window) open.
        event.stopPropagation();
        dismissRef.current("escape");
      }
    }
    function pointerdown(event: PointerEvent | MouseEvent) {
      if (!isTop()) return;
      const target = event.target;
      const inside = refsRef.current.some(
        (ref) => target instanceof Node && ref.current?.contains(target),
      );
      if (!inside) dismissRef.current("outside");
    }
    document.addEventListener("keydown", keydown);
    document.addEventListener("mousedown", pointerdown);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("mousedown", pointerdown);
    };
  }, [open]);
}

const subscribeNever = () => () => {};

/** True in the browser after hydration, so portals never render during SSR or hydration. */
export function useMounted(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
}
