"use client";

// The playhead while the canvas plays: read from the lead video every animation frame, so the
// line glides instead of stepping at `timeupdate`'s few hertz. Only these small components
// re-render each frame; the lanes don't.

import { useEffect, useState } from "react";

import { formatTimecode, timeToX, type View } from "./geometry";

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

interface LiveProps {
  lead: HTMLVideoElement | null;
  mediaStartS: number;
  playing: boolean;
  playheadS: number;
}

/** "00:12.40 / 00:37.05": the playhead from the trimmed start, and the trimmed length. */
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
  return (
    <span
      data-testid="timeline-time"
      className="text-sm whitespace-nowrap text-ink-primary tabular-nums"
    >
      {formatTimecode(timeS - startS)}
      <span className="text-ink-tertiary">
        {" / "}
        {formatTimecode(endS - startS)}
      </span>
    </span>
  );
}

/**
 * The playhead: a white line over the ruler and lanes with a knob on the ruler. While playing it
 * reports where it is (`onFollow`), so the timeline can keep it in view.
 */
export function PlayheadLine({
  view,
  height,
  onFollow,
  ...live
}: LiveProps & {
  view: View;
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
      className="pointer-events-none absolute top-0 z-30 -ml-px w-0.5 bg-white"
      style={{ left: x, height }}
    >
      <span className="absolute -top-0.5 left-1/2 h-3 w-2.5 -translate-x-1/2 rounded-[3px] bg-white" />
    </div>
  );
}
