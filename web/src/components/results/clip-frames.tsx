"use client";

// A clip's frames: the grid's square cover (the finished clip's poster, 9:16 at full height
// over a blurred, darkened copy of itself) and the list's and pop-up's 9:16 player. Before the
// file is ready both show the render's status instead, the grid over the VOD's thumbnail. A clip
// nobody has asked for yet (`idle`, a job that made no clips) shows a frame of the moment from
// its preview video and offers "Render".

import { useEffect, useRef, useState } from "react";

import { PosterVideo } from "@/components/poster-video";
import { Button } from "@/components/ui/button";
import { MediaChip } from "@/components/ui/media-tile";
import type { Candidate } from "@/lib/api/types";
import { clipPoster } from "@/lib/clip-poster";
import {
  isClipReady,
  isClipWorking,
  PENDING_CLIP,
  type ClipExport,
} from "@/lib/clip-export";
import { formatTime } from "@/lib/format";

import { ClipStatus } from "./clip-status";

/** The quiet backdrop behind a clip that has no picture yet. */
export const EMPTY_FRAME =
  "bg-[radial-gradient(90%_60%_at_50%_35%,var(--surface-elevated),var(--surface-media))]";

/** The clip's length: the rendered file's when there is one, else the moment's. */
export function clipLengthS(candidate: Candidate, clip: ClipExport): number {
  return clip.kind === "export"
    ? clip.export.end_s - clip.export.start_s
    : candidate.end_s - candidate.start_s;
}

export function DurationChip({ seconds }: { seconds: number }) {
  return (
    <MediaChip>
      <span className="sr-only">Length</span> {formatTime(seconds)}
    </MediaChip>
  );
}

/**
 * A poster frame for the grid's cover; `null` until it's captured. The finished clip's own, or
 * for an idle clip a frame of the moment from its preview video (`atS`).
 */
function usePoster(
  url: string | null,
  atS: number | null = null,
): string | null {
  const key = url ? `${atS ?? ""} ${url}` : null;
  const [poster, setPoster] = useState<{ key: string; src: string } | null>(
    null,
  );
  useEffect(() => {
    if (!url || !key) return;
    let cancelled = false;
    clipPoster(url, { atS }).then(
      (src) => {
        if (!cancelled) setPoster({ key, src });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [url, atS, key]);
  return key && poster?.key === key ? poster.src : null;
}

/** The frame to show for `clip`: its finished file's, or an idle clip's preview frame. */
function useClipFrame(clip: ClipExport): {
  src: string | null;
  preview: boolean;
} {
  const ready = isClipReady(clip);
  const preview = clip.kind === "idle" ? clip.preview : null;
  const src = usePoster(
    ready ? clip.url : (preview?.url ?? null),
    ready ? null : (preview?.atS ?? null),
  );
  return { src, preview: !ready && preview !== null };
}

/** The picture behind a grid cover's 9:16 frame: the same image, blurred and darkened. */
function BlurredFill({ src }: { src: string }) {
  return (
    // A data: URL captured from the clip, or the VOD's thumbnail.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      aria-hidden="true"
      className="absolute inset-0 size-full scale-125 object-cover blur-xl brightness-[0.4] saturate-150"
    />
  );
}

/** The 9:16 frame in the middle of a square cover, at full height. */
const CENTRE_FRAME =
  "absolute inset-y-0 left-1/2 h-full w-[56.25%] -translate-x-1/2 object-cover";

/**
 * A small picture of a moment for a list row (the highlights dialog, #352), filling its box: the
 * finished clip's poster (9:16, centred over a blurred copy of itself) or an idle clip's preview
 * frame, else the VOD's thumbnail. Nothing when there's neither.
 */
export function ClipThumb({
  clip,
  backdrop,
}: {
  clip: ClipExport | undefined;
  backdrop: string | null;
}) {
  const { src: poster } = useClipFrame(clip ?? PENDING_CLIP);
  if (poster) {
    return (
      <div aria-hidden="true" className="absolute inset-0">
        <BlurredFill src={poster} />
        {/* A data: URL captured from the clip. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={poster}
          alt=""
          className="absolute inset-y-0 left-1/2 aspect-[9/16] h-full -translate-x-1/2 object-cover"
        />
      </div>
    );
  }
  if (!backdrop) return null;
  return (
    // The VOD's own 16:9 thumbnail.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={backdrop}
      alt=""
      aria-hidden="true"
      className="absolute inset-0 size-full object-cover"
    />
  );
}

/**
 * The grid tile's square cover: the finished clip's poster, 9:16 at full height over a blurred
 * copy of itself. Until it's ready, the render's status over the VOD's thumbnail (`backdrop`,
 * the one image the page already has), blurred and dimmed the same way.
 */
export function ClipCover({
  candidate,
  clip,
  backdrop,
  onRetry,
  onRender,
}: {
  candidate: Candidate;
  clip: ClipExport;
  /** The VOD's thumbnail, shown dimmed while the clip renders. */
  backdrop: string | null;
  onRetry: () => void;
  /** Starts rendering an `idle` clip. */
  onRender?: () => void;
}) {
  const ready = isClipReady(clip);
  const { src: poster } = useClipFrame(clip);
  const fill = poster ?? backdrop;
  return (
    <div className={`absolute inset-0 overflow-hidden ${EMPTY_FRAME}`}>
      {fill && <BlurredFill src={fill} />}
      {poster ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={poster}
          alt=""
          className={`${CENTRE_FRAME} transition-transform duration-200 ease-out group-hover/tile:scale-[1.02] motion-safe:animate-scrim-in`}
        />
      ) : (
        backdrop && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={backdrop}
            alt=""
            aria-hidden="true"
            className={`${CENTRE_FRAME} blur-[3px] brightness-50`}
          />
        )
      )}
      {isClipWorking(clip) && (
        // A slow light passing over the cover while the clip renders (none with reduced
        // motion); the poster fades in over it once the file is ready.
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-white/[0.07] to-transparent motion-safe:animate-[sheen_2.6s_ease-in-out_infinite] motion-reduce:hidden"
        />
      )}
      {!ready && (
        // Above the tile's open area so "Try again" stays clickable.
        <div className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center p-2 [&_button]:pointer-events-auto">
          <ClipStatus
            clip={clip}
            onRetry={onRetry}
            onRender={onRender}
            compact
            subject={`clip ${candidate.rank}`}
          />
        </div>
      )}
    </div>
  );
}

/**
 * The list's and pop-up's 9:16 player, or the clip's status while it renders. `onRender` is for
 * a moment past the top 10 that hasn't been asked for yet: it shows "Render this clip" instead.
 */
export function ClipPlayer({
  candidate,
  clip,
  onRetry,
  onRender,
  eager = false,
  youtube = false,
  className = "",
}: {
  candidate: Candidate;
  clip: ClipExport;
  onRetry: () => void;
  onRender?: () => void;
  /** Start loading the clip now (the pop-up), not when it's played (the List's many rows). */
  eager?: boolean;
  /** The clip is from a YouTube video, so its label says "video", not "stream". */
  youtube?: boolean;
  className?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const ready = isClipReady(clip);
  const { src: previewFrame, preview } = useClipFrame(clip);
  const videoFailed = ready && failedUrl === clip.url;
  const span = `${formatTime(candidate.start_s)}–${formatTime(candidate.end_s)}`;
  return (
    <div
      ref={frameRef}
      // Takes focus from "Render this clip" once it's pressed and replaced by the progress.
      tabIndex={-1}
      className={`relative aspect-[9/16] shrink-0 overflow-hidden rounded-card bg-surface-media outline-none ${className}`}
    >
      {/* Only the finished 1080×1920 export plays here, never the 16:9 preview. PosterVideo
          uses object-contain, so fullscreen shows the whole vertical clip (#185). */}
      {ready && !videoFailed ? (
        <PosterVideo
          key={clip.url}
          src={clip.url}
          label={`Clip ${candidate.rank}, ${span} in the ${youtube ? "video" : "stream"}`}
          controls="on-play"
          eager={eager}
          onFailed={() => setFailedUrl(clip.url)}
        />
      ) : onRender ? (
        <div
          className={`absolute inset-0 flex flex-col items-center justify-center gap-2 p-3 text-center ${EMPTY_FRAME}`}
        >
          {preview && previewFrame && (
            // A frame of the moment from its preview video, before the clip is rendered.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={previewFrame}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 size-full object-cover brightness-75"
            />
          )}
          <Button
            variant="media"
            size="sm"
            onClick={() => {
              onRender();
              frameRef.current?.focus();
            }}
          >
            Render this clip
            <span className="sr-only"> (clip {candidate.rank})</span>
          </Button>
        </div>
      ) : (
        <div
          className={`absolute inset-0 flex items-center justify-center p-3 ${EMPTY_FRAME}`}
        >
          <ClipStatus
            clip={clip}
            onRetry={onRetry}
            videoFailed={videoFailed}
            subject={`clip ${candidate.rank}`}
          />
        </div>
      )}
      {!ready && (
        <span className="pointer-events-none absolute right-2 bottom-2">
          <DurationChip seconds={clipLengthS(candidate, clip)} />
        </span>
      )}
    </div>
  );
}
