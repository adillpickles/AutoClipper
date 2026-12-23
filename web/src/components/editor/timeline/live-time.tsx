"use client";

// The playhead while the canvas plays: read from the lead video every animation frame, so the
// line glides instead of stepping at `timeupdate`'s few hertz. Only these small components
// re-render each frame; the lanes don't.

import { useEffect, useState } from "react";

import type { FramedPart } from "@/lib/api/types";
import { partIndexAt } from "@/lib/crop";

import { clipTime, formatTimecode, timeToX, type View } from "./geometry";

/** The playhead in VOD time: the lead video's while it plays, else `restingS`. */
export function useLiveTime(
  lead: HTMLVideoElement | null,
  mediaStartS: number,
  playing: boolean,
  restingS: number,
): number {
  const [liveS, setLiveS] = useState<number | null>(null);
  useEffect(() => {
    if (!playing || !lead || typeof requestAnimationFrame === "undefined") {
      return;
    }
    let frame = requestAnimationFrame(function tick() {
      setLiveS(mediaStartS + lead.currentTime);
      frame = requestAnimationFrame(tick);
    });
    return () => {
      cancelAnimationFrame(frame);
      // The next play starts from the resting playhead, not where this one left off.
      setLiveS(null);
    };
  }, [playing, lead, mediaStartS]);
  return playing && liveS !== null ? liveS : restingS;
}

/**
 * The part of `parts` under the playhead, or null without parts. While the clip plays it's looked
 * up every animation frame, but only a new part re-renders, so a whole canvas can use it.
 */
export function useLivePart(
  parts: readonly FramedPart[] | null,
  lead: HTMLVideoElement | null,
  mediaStartS: number,
  playing: boolean,
  restingS: number,
): FramedPart | null {
  const [liveIndex, setLiveIndex] = useState<number | null>(null);
  useEffect(() => {
    if (
      !playing ||
      !lead ||
      !parts ||
      parts.length < 2 ||
      typeof requestAnimationFrame === "undefined"
    ) {
      return;
    }
    let frame = requestAnimationFrame(function tick() {
      setLiveIndex(partIndexAt(parts, mediaStartS + lead.currentTime));
      frame = requestAnimationFrame(tick);
    });
    return () => {
      cancelAnimationFrame(frame);
      setLiveIndex(null);
    };
  }, [playing, lead, mediaStartS, parts]);
  if (!parts) return null;
  const index =
    playing && liveIndex !== null ? liveIndex : partIndexAt(parts, restingS);
  return parts[index] ?? null;
}

interface LiveProps {
  lead: HTMLVideoElement | null;
  mediaStartS: number;
  playing: boolean;
  playheadS: number;
}

/**
 * "00:12.40 / 00:37.05": the playhead from the trimmed start, and the trimmed length. With the
 * playhead outside the trimmed range the time stays at the nearer edge (00:00.00 before the clip,
 * its length after it), dimmed, so it never reads past the clip or below zero.
 */
export function TimeReadout({
  startS,
  endS,
  ...live
}: LiveProps & { startS: number; endS: number }) {
  const timeS = useLiveTime(
    live.lead,
    live.mediaStartS,
    live.playing,
    live.playheadS,
  );
  const { atS, lengthS, outside } = clipTime(timeS, { startS, endS });
  return (
    <span
      data-testid="timeline-time"
      data-outside={outside || undefined}
      title={outside ? "The playhead is outside the clip" : undefined}
      className="text-sm whitespace-nowrap text-ink-primary tabular-nums"
    >
      <span className={outside ? "text-ink-tertiary" : undefined}>
        {formatTimecode(atS)}
      </span>
      <span className="text-ink-tertiary">
        {" / "}
        {formatTimecode(lengthS)}
      </span>
    </span>
  );
}

/**
 * The playhead: a white line over the lanes with a knob at its top, on the ruler's ticks below
 * the time labels, so it never covers one. While playing it reports where it is (`onFollow`),
 * so the timeline can keep it in view.
 */
export function PlayheadLine({
  view,
  top,
  height,
  onFollow,
  ...live
}: LiveProps & {
  view: View;
  /** Where the knob sits, in px from the top of the ruler. */
  top: number;
  /** From `top` to the bottom of the lanes. */
  height: number;
  onFollow: (x: number) => void;
}) {
  const timeS = useLiveTime(
    live.lead,
    live.mediaStartS,
    live.playing,
    live.playheadS,
  );
  const inSpan = timeS >= view.startS - 1e-6 && timeS <= view.endS + 1e-6;
  const x = timeToX(Math.min(view.endS, Math.max(view.startS, timeS)), view);

  useEffect(() => {
    if (live.playing && inSpan) onFollow(x);
  }, [x, live.playing, inSpan, onFollow]);

  if (!inSpan) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="timeline-playhead"
      className="pointer-events-none absolute z-30 -ml-px w-0.5 bg-white"
      style={{ left: x, top, height }}
    >
      <span className="absolute top-0 left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-[3px] bg-white" />
    </div>
  );
}
