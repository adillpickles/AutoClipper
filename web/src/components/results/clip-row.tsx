"use client";

// One clip in the list view and in the clip pop-up. The list row: the 9:16 player with the
// score in its corner, then the title (a link to the moment on Twitch), the three grades, the
// short summary, the raw statistics behind "Details", and round Download, Share and Edit
// buttons. The pop-up is one card with the same pieces: the player big on the left, and beside
// it the position and arrows, the title, the score next to the grades with their notes, the
// summary, Details, why the layout fell back, and the actions pinned at the bottom.

import { memo, useId, type ReactNode } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import {
  ChevronRightIcon,
  ExternalLinkIcon,
  InfoIcon,
} from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";
import type {
  AnalysisWarning,
  Candidate,
  SignalDetail,
  VodSummary,
} from "@/lib/api/types";
import { clipLayoutNote, type ClipExport } from "@/lib/clip-export";
import { formatTime } from "@/lib/format";
import {
  measuredReason,
  reasonFor,
  signalDetailsFor,
  titleFor,
} from "@/lib/reason";
import { gradesFor, type ClipContext, type ScoreMeaning } from "@/lib/score";
import { isYouTubeVideoId, watchPage } from "@/lib/api/vod";
import { vodTimestampUrl } from "@/lib/share";

import { ClipIconActions, ClipLabeledActions } from "./clip-actions";
import { ClipPlayer } from "./clip-frames";
import { detailsBeyondGrades } from "./results-notes";
import { GradeList, ScoreRing } from "./score-panel";

type Vod = Pick<
  VodSummary,
  "video_id" | "broadcaster_display_name" | "created_at"
>;

export interface ClipRowProps {
  jobId: string;
  candidate: Candidate;
  /** The 0–100 score, or undefined when it has none (nothing measured, or an old result). */
  score?: number;
  /** What the score is for this result's scorer (`scoreMeaning`); plain "Score" when left out. */
  meaning?: ScoreMeaning;
  clip: ClipExport;
  vod: Vod;
  onRetry: (candidate: Candidate) => void;
  /**
   * A clip not asked for yet (a moment past the top 10, or any clip of a job that made none):
   * the player offers "Render this clip", and Download renders it first.
   */
  onRender?: (candidate: Candidate) => void;
  /** The result's warnings, so a grade can say a signal never arrived. */
  warnings?: readonly Pick<AnalysisWarning, "code">[];
  /**
   * The result's clip total and VOD length (`clipContextOf`), so an older result's Viewer clips
   * grade is measured against its VOD like the pipeline's.
   */
  clipContext?: ClipContext;
  /** `list`: a row of the list view. `dialog`: the clip pop-up's card. */
  variant?: "list" | "dialog";
  /** Id for the title, so a dialog can be labelled by it. */
  titleId?: string;
  /** The pop-up's top row (its position and ↑ ↓ ✕). */
  header?: ReactNode;
}

/** The pop-up card's height from 1024px; the player is that tall and sets the card's width. */
const CARD_HEIGHT = "lg:h-[min(86dvh,48rem)]";

/** What following a clip's title does: "Watch on Twitch from 1:58" (or on YouTube). */
function watchLine(candidate: Candidate, videoId: string): string {
  const site = watchPage(videoId)?.site ?? "Twitch";
  return `Watch on ${site} from ${formatTime(candidate.start_s)}`;
}

/**
 * The clip's title, linking to its moment in the VOD on Twitch (or the video on YouTube). The
 * link's description (`describedBy`, "Watch on Twitch from 1:58") lives outside the heading, so
 * the heading, and a dialog labelled by it, read as the title alone.
 */
export function ClipTitle({
  candidate,
  videoId,
  describedBy,
}: {
  candidate: Candidate;
  videoId: string;
  describedBy?: string;
}) {
  const text = titleFor(candidate);
  const href = vodTimestampUrl(videoId, candidate.start_s);
  if (!href) return <>{text}</>;
  return (
    <Tooltip content={watchLine(candidate, videoId)} side="bottom">
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-describedby={describedBy}
        className={`group/title rounded-[4px] decoration-ink-tertiary underline-offset-4 transition-colors hover:underline ${FOCUS_RING}`}
      >
        {text}
        <ExternalLinkIcon className="ml-1.5 inline-block size-[0.8em] -translate-y-px text-ink-tertiary transition-colors group-hover/title:text-ink-primary" />
      </a>
    </Tooltip>
  );
}

/** The raw statistics behind the summary, folded away until asked for. */
export function ClipDetails({
  details,
  className = "",
}: {
  details: readonly SignalDetail[];
  className?: string;
}) {
  if (details.length === 0) return null;
  return (
    <details className={`group/details ${className}`}>
      <summary
        className={`-ml-1 inline-flex cursor-pointer list-none items-center gap-1 rounded-control py-0.5 pr-2 pl-1 text-sm font-medium text-ink-secondary transition-colors select-none hover:text-ink-primary [&::-webkit-details-marker]:hidden ${FOCUS_RING}`}
      >
        <ChevronRightIcon className="size-4 transition-transform duration-150 group-open/details:rotate-90 motion-reduce:transition-none" />
        Details
      </summary>
      <ul
        aria-label="Signals"
        className="mt-2 flex flex-col gap-1.5 border-l border-border-strong pl-3 text-sm text-ink-secondary motion-safe:group-open/details:animate-rise-in"
      >
        {details.map((item, index) => (
          <li key={`${item.kind}-${index}`} className="text-pretty break-words">
            <span className="font-medium text-ink-primary">{item.label}</span>
            <span aria-hidden="true"> · </span>
            <span className="sr-only">:</span> {item.detail}
          </li>
        ))}
      </ul>
    </details>
  );
}

export const ClipRow = memo(function ClipRow({
  jobId,
  candidate,
  score,
  meaning,
  clip,
  vod,
  onRetry,
  onRender,
  warnings,
  clipContext,
  variant = "list",
  titleId,
  header,
}: ClipRowProps) {
  const inDialog = variant === "dialog";
  const watchId = useId();
  const watch = vodTimestampUrl(vod.video_id, candidate.start_s) ? (
    <span id={watchId} hidden>
      {watchLine(candidate, vod.video_id)}
    </span>
  ) : null;
  const context = { ...clipContext, warnings: warnings ?? [] };
  const grades = gradesFor(candidate, context);
  const allDetails = signalDetailsFor(candidate);
  // The pop-up shows each grade's note, so Details leaves out a line a note already says.
  const details = inDialog
    ? detailsBeyondGrades(allDetails, grades)
    : allDetails;
  const summary = reasonFor(candidate, context);
  // With the AI helper's summary on top (#385), the pop-up still says what the app measured.
  const measured = candidate.ai_summary?.trim()
    ? measuredReason(candidate, context)
    : null;
  const player = (
    <ClipPlayer
      key={candidate.candidate_id}
      candidate={candidate}
      clip={clip}
      onRetry={() => onRetry(candidate)}
      onRender={onRender ? () => onRender(candidate) : undefined}
      // The pop-up's one player starts loading when it opens, so Play starts at once.
      eager={inDialog}
      youtube={isYouTubeVideoId(vod.video_id)}
      className={
        inDialog
          ? `h-[min(60dvh,36rem)] w-auto lg:rounded-none! ${CARD_HEIGHT}`
          : "w-32 self-start sm:w-40"
      }
    />
  );
  // In the pop-up with words (Download first, the main action); in a list row as round icons.
  const actions = inDialog ? (
    <ClipLabeledActions
      key={candidate.candidate_id}
      jobId={jobId}
      candidate={candidate}
      clip={clip}
      vod={vod}
      onRender={onRender}
    />
  ) : (
    <ClipIconActions
      key={candidate.candidate_id}
      jobId={jobId}
      candidate={candidate}
      clip={clip}
      vod={vod}
      onRender={onRender}
      variant="control"
      size="lg"
    />
  );

  if (!inDialog) {
    return (
      <article
        data-testid="clip-row"
        data-tour-candidate={candidate.candidate_id}
        data-tour-rank={candidate.rank}
        className="flex min-w-0 gap-4 sm:gap-5"
      >
        <div className="relative shrink-0 self-start">
          {player}
          {score !== undefined && (
            <span className="pointer-events-none absolute top-2 left-2 z-[3]">
              <ScoreRing value={score} label={meaning?.label} />
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-3 py-0.5">
          <h3
            id={titleId}
            className="text-[0.9375rem] leading-6 font-semibold text-pretty break-words text-ink-primary"
          >
            <span
              aria-hidden="true"
              className="mr-1.5 text-ink-tertiary tabular-nums"
            >
              #{candidate.rank}
            </span>
            <span className="sr-only">Clip {candidate.rank}: </span>
            <ClipTitle
              candidate={candidate}
              videoId={vod.video_id}
              describedBy={watch ? watchId : undefined}
            />
          </h3>
          {watch}
          <GradeList grades={grades} variant="chips" />
          <p className="text-sm text-pretty break-words text-ink-secondary">
            {summary}
          </p>
          <ClipDetails details={details} />
          <div className="mt-auto flex items-center gap-2 pt-1">{actions}</div>
        </div>
      </article>
    );
  }

  // The pop-up's layout note: why this finished clip doesn't look exactly as asked.
  const layoutNote = clipLayoutNote(clip);
  return (
    <article
      data-testid="clip-row"
      className={`flex min-h-full flex-col lg:grid lg:min-h-0 lg:grid-cols-[auto_25rem] lg:grid-rows-[auto_minmax(0,1fr)_auto] ${CARD_HEIGHT}`}
    >
      {header && (
        <div className="sticky top-0 z-10 bg-surface-canvas/90 px-4 py-3 backdrop-blur-md lg:static lg:col-start-2 lg:row-start-1 lg:bg-transparent lg:px-6 lg:pt-5 lg:pb-3 lg:backdrop-blur-none">
          {header}
        </div>
      )}
      <div
        data-tour="clip-player"
        className="flex justify-center px-4 lg:col-start-1 lg:row-span-3 lg:row-start-1 lg:bg-surface-media lg:px-0"
      >
        {player}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-5 px-4 pt-5 pb-6 lg:col-start-2 lg:row-start-2 lg:overflow-y-auto lg:px-6 lg:pt-1">
        <h2
          id={titleId}
          className="text-[1.25rem] leading-7 font-semibold tracking-[-0.01em] text-balance break-words text-ink-primary"
        >
          <ClipTitle
            candidate={candidate}
            videoId={vod.video_id}
            describedBy={watch ? watchId : undefined}
          />
        </h2>
        {watch}
        {/* Why it was picked: the score, the grades and the reason (the sample tour's stop). */}
        <div data-tour="clip-why" className="flex flex-col gap-5">
          <div className="flex items-start gap-4">
            {score !== undefined && (
              <ScoreRing value={score} size="lg" label={meaning?.label} />
            )}
            <GradeList grades={grades} className="flex-1 pt-0.5" />
          </div>
          {score !== undefined && meaning?.caption && (
            <p
              data-testid="score-meaning"
              className="-mt-2 text-sm text-pretty text-ink-tertiary"
            >
              {meaning.caption}
            </p>
          )}
          <p className="text-label leading-6 text-pretty break-words text-ink-primary/90">
            {summary}
          </p>
          {measured && measured !== summary && (
            <p
              data-testid="clip-measured-reason"
              className="-mt-2 text-sm text-pretty break-words text-ink-tertiary"
            >
              {measured}
            </p>
          )}
        </div>
        <ClipDetails details={details} />
        {layoutNote && (
          <p className="flex items-start gap-2 text-sm text-pretty text-ink-tertiary">
            <InfoIcon className="mt-0.5 size-4" />
            <span data-testid="clip-layout-note">{layoutNote}</span>
          </p>
        )}
      </div>
      <div
        role="group"
        aria-label="Clip actions"
        data-testid="clip-actions"
        className="sticky bottom-0 z-10 mt-auto flex items-center gap-2 border-t border-border-subtle bg-surface-canvas px-4 py-3 lg:static lg:col-start-2 lg:row-start-3 lg:mt-0 lg:bg-transparent lg:px-6 lg:py-4"
      >
        {actions}
      </div>
    </article>
  );
});
