"use client";

import { useEffect, useId, useRef, useState } from "react";

import { Button, MEDIA_FOCUS_RING } from "@/components/ui/button";
import { usePosterFrame } from "@/lib/use-poster-frame";

/**
 * A finished video that shows a real frame before it plays (#217): the poster comes from
 * `usePosterFrame`, and a soft placeholder with a play glyph covers it until a frame is in.
 * It fills its parent (`absolute inset-0`), so the parent sets the size and aspect ratio and
 * must be `relative`. Used by the results page's players, the clip editor and the highlights player.
 *
 * If the video fails to load, the placeholder goes away either way (#238). With `onFailed` the
 * parent decides what replaces the player (the results page shows its own message); without
 * it, a short "can't be played" note with a Retry button takes its place, and Retry loads the
 * file again from scratch.
 *
 * `controls="on-play"` (the results list and clip pop-up) shows one centred play button at rest
 * instead of the browser's controls, and the controls once the video plays or takes focus.
 */
export function PosterVideo({
  src,
  label,
  onFailed,
  posterWidth,
  controls = "always",
}: {
  src: string;
  label: string;
  onFailed?: () => void;
  /** Widest poster frame to grab, in pixels; larger views want a sharper one. */
  posterWidth?: number;
  controls?: "always" | "on-play";
}) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const statusRef = useRef<HTMLDivElement | null>(null);
  const videoId = useId();

  // Retry removes its own button, so keep keyboard focus from falling to <body>: on the new
  // player while it loads, or on the message if the retry fails too.
  useEffect(() => {
    if (attempt === 0) return;
    if (failed && !onFailed) statusRef.current?.focus();
    else if (!failed) document.getElementById(videoId)?.focus();
  }, [failed, onFailed, attempt, videoId]);

  if (failed && !onFailed) {
    return (
      <div
        ref={statusRef}
        tabIndex={-1}
        role="status"
        className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[radial-gradient(80%_60%_at_50%_40%,var(--surface-elevated),var(--surface-media))] p-4 text-center text-sm text-ink-secondary"
      >
        <p className="max-w-52 text-pretty">
          This video can&apos;t be played here. Try again, or download it
          instead.
        </p>
        <Button
          variant="media"
          size="sm"
          onClick={() => {
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        >
          Retry
        </Button>
      </div>
    );
  }

  return (
    <PosterVideoPlayer
      // A fresh element per attempt: a new load and a new poster capture.
      key={attempt}
      id={videoId}
      src={src}
      label={label}
      posterWidth={posterWidth}
      controls={controls}
      failed={failed}
      onError={() => {
        setFailed(true);
        onFailed?.();
      }}
    />
  );
}

function PlayGlyph() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="ml-0.5 size-6">
      <polygon points="6,4.5 6,15.5 15,10" fill="currentColor" />
    </svg>
  );
}

function PosterVideoPlayer({
  id,
  src,
  label,
  posterWidth,
  controls,
  failed,
  onError,
}: {
  id: string;
  src: string;
  label: string;
  posterWidth?: number;
  controls: "always" | "on-play";
  failed: boolean;
  onError: () => void;
}) {
  const { showFrame, videoProps } = usePosterFrame(src, {
    width: posterWidth,
  });
  // With `on-play`, the browser's controls appear once the video plays or takes focus, and stay.
  const [engaged, setEngaged] = useState(controls === "always");
  const focusOnEngage = useRef(false);

  // The play button goes away when it's pressed, so keyboard focus moves on to the video (whose
  // controls are showing by then) instead of falling to <body>.
  useEffect(() => {
    if (!engaged || !focusOnEngage.current) return;
    focusOnEngage.current = false;
    document.getElementById(id)?.focus();
  }, [engaged, id]);

  function play() {
    focusOnEngage.current = true;
    setEngaged(true);
    const video = document.getElementById(id);
    if (video instanceof HTMLVideoElement) {
      video.play()?.catch(() => undefined);
    }
  }

  return (
    <>
      <video
        {...videoProps}
        id={id}
        src={src}
        controls={engaged}
        // With `on-play`, the play button is the Tab stop at rest and the video after it.
        tabIndex={controls === "on-play" ? (engaged ? 0 : -1) : undefined}
        playsInline
        onPlay={(event) => {
          setEngaged(true);
          videoProps.onPlay(event);
        }}
        onFocus={() => setEngaged(true)}
        onError={onError}
        className="absolute inset-0 size-full object-contain"
        aria-label={label}
      />
      {!showFrame && !failed && (
        <div
          aria-hidden="true"
          data-testid="clip-frame-placeholder"
          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[radial-gradient(80%_60%_at_50%_40%,var(--surface-elevated),var(--surface-media))]"
        >
          {engaged && (
            <span className="flex size-14 items-center justify-center rounded-pill bg-white/10 text-white ring-1 ring-white/20 backdrop-blur-sm motion-safe:animate-pulse">
              <PlayGlyph />
            </span>
          )}
        </div>
      )}
      {!engaged && !failed && (
        <button
          type="button"
          onClick={play}
          aria-label={`Play ${label}`}
          className={`absolute inset-0 m-auto flex size-14 items-center justify-center rounded-pill bg-black/55 text-white ring-1 ring-white/25 backdrop-blur-sm transition-colors duration-150 hover:bg-black/75 ${MEDIA_FOCUS_RING}`}
        >
          <PlayGlyph />
        </button>
      )}
    </>
  );
}
