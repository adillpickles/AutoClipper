"use client";

// The ruler's time labels (#272), centred on their ticks. A label the scroller's edge would cut
// is left out, so the ruler never shows "5" for "1:45". Only this component follows the scroll;
// the lanes don't re-render as the timeline scrolls.

import { useEffect, useState, type RefObject } from "react";

import { labelsInView, timeToX, type RulerTick, type View } from "./geometry";

export function RulerLabels({
  ticks,
  view,
  scrollerRef,
  viewportPx,
  gutterPx,
}: {
  ticks: readonly RulerTick[];
  view: View;
  /** The scroller the lanes move in. */
  scrollerRef: RefObject<HTMLElement | null>;
  /** Its width; 0 before it's measured, when every label shows. */
  viewportPx: number;
  /** Room left of the lanes inside the scroller. */
  gutterPx: number;
}) {
  const [scrollLeft, setScrollLeft] = useState(0);
  useEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    let frame: number | null = null;
    const read = () => {
      frame = null;
      setScrollLeft(element.scrollLeft);
    };
    const onScroll = () => {
      if (typeof requestAnimationFrame === "undefined") read();
      else frame ??= requestAnimationFrame(read);
    };
    read();
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollerRef]);

  const left = scrollLeft - gutterPx;
  const labelled =
    viewportPx > 0
      ? labelsInView(ticks, view, left, left + viewportPx)
      : ticks.filter((tick) => tick.label !== null);
  return labelled.map((tick) => (
    <span
      key={tick.timeS}
      aria-hidden="true"
      data-testid="ruler-label"
      className="absolute top-0 -translate-x-1/2 text-2xs text-ink-tertiary tabular-nums"
      style={{ left: timeToX(tick.timeS, view) }}
    >
      {tick.label}
    </span>
  ));
}
