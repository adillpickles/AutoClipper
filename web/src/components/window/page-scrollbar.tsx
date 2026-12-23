"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";

const never = () => () => {};
const inWindowsWindow = () =>
  document.documentElement.dataset.window === "windows";

const MIN_THUMB_PX = 40;
const GAP_PX = 3;

/** Where the thumb goes in a track of `track` px, or null when there's nothing to scroll. */
export function thumbPlace({
  scrollHeight,
  viewHeight,
  scrollTop,
  track,
}: {
  scrollHeight: number;
  viewHeight: number;
  scrollTop: number;
  track: number;
}): { size: number; offset: number } | null {
  const range = scrollHeight - viewHeight;
  if (range < 1 || track <= MIN_THUMB_PX) return null;
  const size = Math.max(MIN_THUMB_PX, (track * viewHeight) / scrollHeight);
  const at = Math.min(1, Math.max(0, scrollTop / range));
  return { size, offset: (track - size) * at };
}

/**
 * The page's scroll bar in AutoClipper's Windows window. A normal one would take a strip off the
 * window's right side, so the window's buttons would sit beside it and move from page to page.
 * This one floats over the page below them, and looks like every other scroll bar in the app.
 */
export function PageScrollbar() {
  const shown = useSyncExternalStore(never, inWindowsWindow, () => false);
  return shown ? <Bar /> : null;
}

function Bar() {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!track || !thumb) return;
    const page = document.documentElement;

    const place = () => {
      // Hidden while a dialog keeps the page still.
      const locked = document.body.style.overflow === "hidden";
      const spot = locked
        ? null
        : thumbPlace({
            scrollHeight: page.scrollHeight,
            viewHeight: window.innerHeight,
            scrollTop: window.scrollY,
            track: track.clientHeight - 2 * GAP_PX,
          });
      track.style.visibility = spot ? "visible" : "hidden";
      if (!spot) return;
      thumb.style.height = `${spot.size}px`;
      thumb.style.transform = `translateY(${GAP_PX + spot.offset}px)`;
    };

    const press = (event: PointerEvent) => {
      if (event.button !== 0) return;
      event.preventDefault();
      if (event.target !== thumb) {
        // Beside the thumb: a page further that way.
        const up = event.clientY < thumb.getBoundingClientRect().top;
        window.scrollBy({ top: (up ? -0.875 : 0.875) * window.innerHeight });
        return;
      }
      const startY = event.clientY;
      const startScroll = window.scrollY;
      const travel = track.clientHeight - 2 * GAP_PX - thumb.offsetHeight;
      const range = page.scrollHeight - window.innerHeight;
      const move = (next: PointerEvent) =>
        window.scrollTo({
          top: startScroll + ((next.clientY - startY) / travel) * range,
          behavior: "instant",
        });
      const end = () => {
        delete track.dataset.held;
        thumb.removeEventListener("pointermove", move);
        thumb.removeEventListener("lostpointercapture", end);
      };
      track.dataset.held = "";
      thumb.setPointerCapture(event.pointerId);
      thumb.addEventListener("pointermove", move);
      thumb.addEventListener("lostpointercapture", end);
    };

    place();
    const size = new ResizeObserver(place);
    size.observe(document.body);
    size.observe(page);
    const lock = new MutationObserver(place);
    lock.observe(document.body, { attributeFilter: ["style"] });
    window.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    track.addEventListener("pointerdown", press);
    return () => {
      size.disconnect();
      lock.disconnect();
      window.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
      track.removeEventListener("pointerdown", press);
    };
  }, []);

  return (
    <div ref={trackRef} aria-hidden="true" className="page-scrollbar">
      <div ref={thumbRef} />
    </div>
  );
}
