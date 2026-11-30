"use client";

// The results grid: square covers (the 9:16 clip centred on a blurred fill) with the length, a
// "#1" on the top pick and the render's progress; under each, the colored score with download,
// share and edit, then the title with the one-line reason in a tooltip. The cover or title opens
// the clip's pop-up.

import { memo } from "react";

import { MediaTile } from "@/components/ui/media-tile";
import { Skeleton } from "@/components/ui/skeleton";
import type { Candidate, VodSummary } from "@/lib/api/types";
import { PENDING_CLIP, type ClipExport } from "@/lib/clip-export";
import { reasonFor, titleFor } from "@/lib/reason";

import { ClipIconActions } from "./clip-actions";
import { ClipCover, clipLengthS, DurationChip } from "./clip-frames";
import { ScoreValue } from "./score-panel";

/** 2 columns on phones up to 6 at 1440px. */
export const GRID_CLASS =
  "grid grid-cols-2 gap-x-3 gap-y-6 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6";

type Vod = Pick<
  VodSummary,
  "video_id" | "broadcaster_display_name" | "created_at"
>;

/** The "#1" badge on the top pick's cover. */
export function TopPickBadge() {
  return (
    <span className="inline-flex h-5 items-center rounded-pill bg-accent px-1.5 text-2xs font-bold text-accent-ink tabular-nums">
      <span className="sr-only">Top pick, rank</span> #1
    </span>
  );
}

/**
 * One tile. Memoized so an export poll re-renders only the tile whose clip changed (#241);
 * `onOpen` and `onRetry` take the candidate, so the parent passes stable callbacks.
 */
const ClipTile = memo(function ClipTile({
  jobId,
  candidate,
  score,
  clip,
  vod,
  backdrop,
  onOpen,
  onRetry,
  onRender,
}: {
  jobId: string;
  candidate: Candidate;
  score: number;
  clip: ClipExport;
  vod: Vod;
  backdrop: string | null;
  onOpen: (candidate: Candidate) => void;
  onRetry: (candidate: Candidate) => void;
  onRender?: (candidate: Candidate) => void;
}) {
  const render =
    clip.kind === "idle" && onRender ? () => onRender(candidate) : undefined;
  return (
    <li className="min-w-0" data-testid="clip-tile">
      <MediaTile
        aspect="1/1"
        appear
        cover={
          <ClipCover
            candidate={candidate}
            clip={clip}
            backdrop={backdrop}
            onRetry={() => onRetry(candidate)}
            onRender={render}
          />
        }
        overlays={{
          topLeft: candidate.rank === 1 ? <TopPickBadge /> : undefined,
          bottomRight: <DurationChip seconds={clipLengthS(candidate, clip)} />,
        }}
        belowCover={
          <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-1">
            <ScoreValue value={score} />
            <div className="-mr-1.5 flex items-center">
              <ClipIconActions
                jobId={jobId}
                candidate={candidate}
                clip={clip}
                vod={vod}
                onRender={onRender}
              />
            </div>
          </div>
        }
        title={
          <>
            <span className="sr-only">Clip {candidate.rank}:</span>{" "}
            {titleFor(candidate)}
          </>
        }
        titleTooltip={reasonFor(candidate)}
        titleLines={2}
        onOpen={() => onOpen(candidate)}
      />
    </li>
  );
});

export function ClipGrid({
  jobId,
  candidates,
  scores,
  clips,
  vod,
  backdrop,
  onOpen,
  onRetry,
  onRender,
}: {
  jobId: string;
  candidates: readonly Candidate[];
  scores: ReadonlyMap<string, number>;
  clips: Record<string, ClipExport>;
  vod: Vod;
  /** The VOD's thumbnail, behind each cover until its clip is ready. */
  backdrop: string | null;
  onOpen: (candidate: Candidate) => void;
  onRetry: (candidate: Candidate) => void;
  /** Starts rendering a clip nobody has asked for yet (a job that made no clips). */
  onRender?: (candidate: Candidate) => void;
}) {
  return (
    <ol role="list" aria-label="Clips" className={GRID_CLASS}>
      {candidates.map((candidate) => (
        <ClipTile
          key={candidate.candidate_id}
          jobId={jobId}
          candidate={candidate}
          score={scores.get(candidate.candidate_id) ?? 50}
          clip={clips[candidate.candidate_id] ?? PENDING_CLIP}
          vod={vod}
          backdrop={backdrop}
          onOpen={onOpen}
          onRetry={onRetry}
          onRender={onRender}
        />
      ))}
    </ol>
  );
}

/** The grid's placeholder while the analysis runs: ten empty tiles. */
export function ClipGridSkeleton({
  count = 10,
  label,
}: {
  count?: number;
  label: string;
}) {
  return (
    <ol role="list" aria-label={label} aria-busy="true" className={GRID_CLASS}>
      {Array.from({ length: count }, (_, index) => (
        <li key={index} aria-hidden="true" className="flex flex-col gap-2">
          <div className="aspect-square w-full rounded-card bg-surface-panel motion-safe:animate-pulse" />
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-5 w-8" />
            <div className="flex gap-1">
              <Skeleton className="size-8 rounded-pill" />
              <Skeleton className="size-8 rounded-pill" />
              <Skeleton className="size-8 rounded-pill" />
            </div>
          </div>
          <Skeleton className="h-3.5 w-4/5" />
        </li>
      ))}
    </ol>
  );
}
