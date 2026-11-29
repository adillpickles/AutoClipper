"use client";

// A fade on the ends of a row that scrolls sideways, on whichever side has more past it, so a
// cut-off thumbnail reads as "scroll for more" rather than as a layout bug.

import { useEffect, useState, type CSSProperties } from "react";

/** How far the fade reaches into the row. */
const FADE = "1.5rem";

/** The mask for a row with more content past its start, its end, both or neither. */
export function edgeFadeStyle(
  start: boolean,
  end: boolean,
): CSSProperties | undefined {
  if (!start && !end) return undefined;
  const from = start ? "transparent" : "black";
  const to = end ? "transparent" : "black";
  const mask = `linear-gradient(to right, ${from}, black ${FADE}, black calc(100% - ${FADE}), ${to})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

interface Ends {
  start: boolean;
  end: boolean;
}

const NO_FADE: Ends = { start: false, end: false };

/**
 * `[target, style]`: pass `target` as the `ref` of the element that scrolls sideways and `style`
 * as its style. The fade follows scrolling, the row's size and its items (added, removed or
 * resized), and is off while everything fits.
 */
export function useEdgeFade<T extends HTMLElement>(): readonly [
  (element: T | null) => void,
  CSSProperties | undefined,
] {
  const [element, setElement] = useState<T | null>(null);
  const [ends, setEnds] = useState<Ends>(NO_FADE);

  useEffect(() => {
    if (!element) return;
    const update = () => {
      const max = element.scrollWidth - element.clientWidth;
      const start = element.scrollLeft > 1;
      const end = element.scrollLeft < max - 1;
      setEnds((prev) =>
        prev.start === start && prev.end === end ? prev : { start, end },
      );
    };
    element.addEventListener("scroll", update, { passive: true });

    // ResizeObserver reports each element once when it starts watching it, which takes the
    // first measurement; the item list is watched again whenever it changes.
    const resize =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    const watch = () => {
      if (!resize) return;
      resize.disconnect();
      resize.observe(element);
      for (const item of Array.from(element.children)) resize.observe(item);
    };
    watch();
    const items =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            watch();
            update();
          });
    items?.observe(element, { childList: true });

    return () => {
      element.removeEventListener("scroll", update);
      resize?.disconnect();
      items?.disconnect();
    };
  }, [element]);

  return [setElement, edgeFadeStyle(ends.start, ends.end)] as const;
}
