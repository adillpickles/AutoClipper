"use client";

import { useEffect, useRef, type CSSProperties } from "react";

/** Start playback, ignoring a refused autoplay and browsers (or jsdom) without a promise. */
export function playQuietly(video: HTMLVideoElement) {
  try {
    const playing = video.play() as Promise<void> | undefined;
    if (playing && typeof playing.catch === "function") {
      playing.catch(() => {
        // Autoplay policies refuse play() without a user gesture; the lead video decides.
      });
    }
  } catch {
    // Not supported here (jsdom): nothing to follow.
  }
}

/** How far a follower may drift from the lead while both play, in seconds. */
const PLAYING_DRIFT_S = 0.25;
/** While paused, followers show exactly the lead's frame. */
const PAUSED_DRIFT_S = 0.04;

/**
 * A muted copy of the lead video that plays, pauses and seeks with it: the second pane of a
 * split layout, the blurred fill behind Full frame, the crop frame. Hidden from assistive
 * technology; the lead video is the one that's announced and heard.
 */
export function FollowerVideo({
  lead,
  src,
  className = "",
  style,
  onFrame,
}: {
  lead: HTMLVideoElement | null;
  src: string;
  className?: string;
  style?: CSSProperties;
  /** The copy has a frame to show (`loadeddata`). */
  onFrame?: () => void;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const copy = ref.current;
    if (!lead || !copy) return;
    const sync = () => {
      const drift = Math.abs(copy.currentTime - lead.currentTime);
      if (drift > (lead.paused ? PAUSED_DRIFT_S : PLAYING_DRIFT_S)) {
        try {
          copy.currentTime = lead.currentTime;
        } catch {
          // Not seekable yet; `loadedmetadata` syncs it.
        }
      }
    };
    const onPlay = () => {
      sync();
      playQuietly(copy);
    };
    const onPause = () => {
      copy.pause();
      sync();
    };
    const onRate = () => {
      copy.playbackRate = lead.playbackRate;
    };
    const onReady = () => {
      sync();
      if (!lead.paused) playQuietly(copy);
    };
    lead.addEventListener("play", onPlay);
    lead.addEventListener("pause", onPause);
    lead.addEventListener("seeking", sync);
    lead.addEventListener("seeked", sync);
    lead.addEventListener("timeupdate", sync);
    lead.addEventListener("ratechange", onRate);
    copy.addEventListener("loadedmetadata", onReady);
    onReady();
    return () => {
      lead.removeEventListener("play", onPlay);
      lead.removeEventListener("pause", onPause);
      lead.removeEventListener("seeking", sync);
      lead.removeEventListener("seeked", sync);
      lead.removeEventListener("timeupdate", sync);
      lead.removeEventListener("ratechange", onRate);
      copy.removeEventListener("loadedmetadata", onReady);
    };
  }, [lead, src]);

  return (
    <video
      ref={ref}
      src={src}
      muted
      playsInline
      preload="auto"
      aria-hidden="true"
      tabIndex={-1}
      onLoadedData={onFrame}
      className={`pointer-events-none max-w-none ${className}`}
      style={style}
    />
  );
}
