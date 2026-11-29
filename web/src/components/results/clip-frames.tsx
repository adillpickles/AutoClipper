"use client";

// A clip's 9:16 frame: the grid's static cover (a poster of the finished clip) and the list's
// and pop-up's player. Before the file is ready both show the render's status instead.

import { useEffect, useState } from "react";

import { PosterVideo } from "@/components/poster-video";
import { MediaChip } from "@/components/ui/media-tile";
import type { Candidate } from "@/lib/api/types";
import { clipPoster } from "@/lib/clip-poster";
import { isClipReady, type ClipExport } from "@/lib/clip-export";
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
      <span className="sr-only">Length </span>
      {formatTime(seconds)}
    </MediaChip>
  );
}

/** A poster frame of a finished clip, for the grid's cover; `null` until it's captured. */
function usePoster(url: string | null): string | null {
  const [poster, setPoster] = useState<{ url: string; src: string } | null>(
    null,
  );
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    clipPoster(url).then(
      (src) => {
        if (!cancelled) setPoster({ url, src });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [url]);
  return url && poster?.url === url ? poster.src : null;
}

/** The grid tile's cover: the finished clip's poster, or its render status. */
export function ClipCover({
  candidate,
  clip,
  onRetry,
}: {
  candidate: Candidate;
  clip: ClipExport;
  onRetry: () => void;
}) {
  const ready = isClipReady(clip);
  const poster = usePoster(ready ? clip.url : null);
  return (
    <div className={`absolute inset-0 ${EMPTY_FRAME}`}>
      {poster && (
        // A data: URL captured from the clip itself.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={poster}
          alt=""
          className="size-full object-cover transition-transform duration-200 ease-out group-hover/tile:scale-[1.02] motion-safe:animate-scrim-in"
        />
      )}
      {!ready && (
        // Above the tile's open area so "Try again" stays clickable.
        <div className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center p-2 [&_button]:pointer-events-auto">
          <ClipStatus
            clip={clip}
            onRetry={onRetry}
            compact
            subject={`clip ${candidate.rank}`}
          />
        </div>
      )}
    </div>
  );
}

/** The list's and pop-up's 9:16 player, or the clip's status while it renders. */
export function ClipPlayer({
  candidate,
  clip,
  onRetry,
  className = "",
}: {
  candidate: Candidate;
  clip: ClipExport;
  onRetry: () => void;
  className?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const ready = isClipReady(clip);
  const videoFailed = ready && failedUrl === clip.url;
  const span = `${formatTime(candidate.start_s)}–${formatTime(candidate.end_s)}`;
  return (
    <div
      className={`relative aspect-[9/16] shrink-0 overflow-hidden rounded-card bg-surface-media ${className}`}
    >
      {/* Only the finished 1080×1920 export plays here, never the 16:9 preview. PosterVideo
          uses object-contain, so fullscreen shows the whole vertical clip (#185). */}
      {ready && !videoFailed ? (
        <PosterVideo
          key={clip.url}
          src={clip.url}
          label={`Clip ${candidate.rank}, ${span} in the stream`}
          onFailed={() => setFailedUrl(clip.url)}
        />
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
