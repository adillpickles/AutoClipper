"use client";

// The results grid: square covers (the 9:16 clip centred on a blurred fill) with the score as a
// ring in the top-left corner, the length in the bottom-right and the render's progress; under
// each, the title (the one-line reason in a tooltip) with round download, share and edit buttons
// beside it, or under it when the tile is narrow. The cover or title opens the clip's pop-up.

import { memo } from "react";

import { MediaTile } from "@/components/ui/media-tile";
import { Skeleton } from "@/components/ui/skeleton";
import type { Candidate, VodSummary } from "@/lib/api/types";
import { PENDING_CLIP, type ClipExport } from "@/lib/clip-export";
import { reasonFor, titleFor } from "@/lib/reason";
import type { ClipContext } from "@/lib/score";

import { ClipIconActions } from "./clip-actions";
import { ClipCover, clipLengthS, DurationChip } from "./clip-frames";
import { ScoreRing } from "./score-panel";

/**
 * The page's whole width: 2 columns on phones, 3, then 4 at 1024px and 5 from 1536px, so the top
 * 10 fill two even rows on a wide screen and the covers grow with the window.
 */
export const GRID_CLASS =
  "grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-3 lg:grid-cols-4 lg:gap-x-5 2xl:grid-cols-5";

type Vod = Pick<
  VodSummary,
  "video_id" | "broadcaster_display_name" | "created_at"
>;

/**
 * One tile. Memoized so an export poll re-renders only the tile whose clip changed (#241);
 * `onOpen` and `onRetry` take the candidate, so the parent passes stable callbacks.
 */
const ClipTile = memo(function ClipTile({
  jobId,
  candidate,
  score,
  scoreLabel,
  clip,
  vod,
  backdrop,
  onOpen,
  onRetry,
  onRender,
  clipContext,
}: {
  jobId: string;
  candidate: Candidate;
  /** The 0–100 score, or undefined when it has none: then no ring, never a made-up one. */
  score?: number;
  /** Read before the number (`scoreMeaning`): "Score", or "Model rating". */
  scoreLabel?: string;
  clip: ClipExport;
  vod: Vod;
  backdrop: string | null;
  onOpen: (candidate: Candidate) => void;
  onRetry: (candidate: Candidate) => void;
  onRender?: (candidate: Candidate) => void;
  clipContext?: ClipContext;
}) {
  const render =
    clip.kind === "idle" && onRender ? () => onRender(candidate) : undefined;
  return (
    <li
      className="min-w-0"
      data-testid="clip-tile"
      data-tour-candidate={candidate.candidate_id}
      data-tour-rank={candidate.rank}
    >
      <MediaTile
        aspect="1/1"
        appear
        cover={
          <>
            <ClipCover
              candidate={candidate}
              clip={clip}
              backdrop={backdrop}
              onRetry={() => onRetry(candidate)}
              onRender={render}
            />
            {/* In the cover, under the tile's open area, so a click on the score opens the
                clip like the rest of the cover does. */}
            {score !== undefined && (
              <span className="pointer-events-none absolute top-2 left-2">
                <ScoreRing value={score} label={scoreLabel} />
              </span>
            )}
          </>
        }
        overlays={{
          bottomRight: <DurationChip seconds={clipLengthS(candidate, clip)} />,
        }}
        actions={
          <ClipIconActions
            jobId={jobId}
            candidate={candidate}
            clip={clip}
            vod={vod}
            onRender={onRender}
          />
        }
        actionsWrap
        title={
          <>
            {/* The rank, as the editor's title and the timeline show it: the ring is the
                moment's score or the model's rating, and only the rating follows the order. */}
            <span
              aria-hidden="true"
              className="mr-1 font-semibold text-ink-tertiary tabular-nums"
            >
              #{candidate.rank}
            </span>
            <span className="sr-only">Clip {candidate.rank}:</span>{" "}
            {titleFor(candidate)}
          </>
        }
        titleTooltip={
          <span className="block break-words">
            {reasonFor(candidate, clipContext)}
          </span>
        }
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
  scoreLabel,
  clips,
  vod,
  backdrop,
  onOpen,
  onRetry,
  onRender,
  clipContext,
}: {
  jobId: string;
  candidates: readonly Candidate[];
  scores: ReadonlyMap<string, number>;
  /** Read before each number (`scoreMeaning`); "Score" when left out. */
  scoreLabel?: string;
  clips: Record<string, ClipExport>;
  vod: Vod;
  /** The VOD's thumbnail, behind each cover until its clip is ready. */
  backdrop: string | null;
  onOpen: (candidate: Candidate) => void;
  onRetry: (candidate: Candidate) => void;
  /** Starts rendering a clip nobody has asked for yet (a job that made no clips). */
  onRender?: (candidate: Candidate) => void;
  /** The result's clip total and VOD length, for an older result's plain reasons. */
  clipContext?: ClipContext;
}) {
  return (
    <ol role="list" aria-label="Clips" data-tour="clips" className={GRID_CLASS}>
      {candidates.map((candidate) => (
        <ClipTile
          key={candidate.candidate_id}
          jobId={jobId}
          candidate={candidate}
          score={scores.get(candidate.candidate_id)}
          scoreLabel={scoreLabel}
          clip={clips[candidate.candidate_id] ?? PENDING_CLIP}
          vod={vod}
          backdrop={backdrop}
          onOpen={onOpen}
          onRetry={onRetry}
          onRender={onRender}
          clipContext={clipContext}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Skeleton className="h-3.5 min-w-24 flex-1" />
            <div className="flex gap-1">
              <Skeleton className="size-8 rounded-pill" />
              <Skeleton className="size-8 rounded-pill" />
              <Skeleton className="size-8 rounded-pill" />
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}
