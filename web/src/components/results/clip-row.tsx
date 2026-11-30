"use client";

// One clip in the list view and in the clip pop-up: the score and grades, the 9:16 player, the
// title, where it is in the stream (with a link to that moment on Twitch), the reason and the
// signals behind it, and Download, Share and Edit.

import { memo, type ReactNode } from "react";

import { iconButtonClasses } from "@/components/ui/icon-button";
import { ExternalLinkIcon } from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";
import type { AnalysisWarning, Candidate, VodSummary } from "@/lib/api/types";
import { clipLayoutNote, type ClipExport } from "@/lib/clip-export";
import { formatTime } from "@/lib/format";
import { reasonFor, signalDetailsFor, titleFor } from "@/lib/reason";
import { vodTimestampUrl } from "@/lib/share";

import { ClipTextActions } from "./clip-actions";
import { ClipPlayer } from "./clip-frames";
import { ScorePanel } from "./score-panel";

type Vod = Pick<
  VodSummary,
  "video_id" | "broadcaster_display_name" | "created_at"
>;

export interface ClipRowProps {
  jobId: string;
  candidate: Candidate;
  score: number;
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
  /** `list` draws the player and text in a bordered panel; `dialog` in a card on the scrim. */
  variant?: "list" | "dialog";
  /** Id for the title, so a dialog can be labelled by it. */
  titleId?: string;
  /** A row above the card, lined up with it (the pop-up's position and ↑ ↓ ✕). */
  header?: ReactNode;
}

/** The clip's place in the stream and a link to watch it there. */
function StreamPosition({
  candidate,
  videoId,
}: {
  candidate: Candidate;
  videoId: string;
}) {
  const twitch = vodTimestampUrl(videoId, candidate.start_s);
  return (
    <p className="flex items-center gap-1 text-sm text-ink-secondary tabular-nums">
      <span>
        <span className="sr-only">In the stream at</span>{" "}
        {formatTime(candidate.start_s)}–{formatTime(candidate.end_s)}
      </span>
      {twitch && (
        <Tooltip content="Watch on Twitch">
          <a
            href={twitch}
            target="_blank"
            rel="noreferrer"
            aria-label={`Watch clip ${candidate.rank} on Twitch`}
            className={iconButtonClasses({ size: "sm", className: "-my-1" })}
          >
            <ExternalLinkIcon />
          </a>
        </Tooltip>
      )}
    </p>
  );
}

export const ClipRow = memo(function ClipRow({
  jobId,
  candidate,
  score,
  clip,
  vod,
  onRetry,
  onRender,
  warnings,
  variant = "list",
  titleId,
  header,
}: ClipRowProps) {
  const details = signalDetailsFor(candidate);
  const inDialog = variant === "dialog";
  // The pop-up says why a finished clip fell back; the list leaves it to the warnings icon.
  const layoutNote = inDialog ? clipLayoutNote(clip) : null;
  // In the pop-up every column sits on a solid panel, so the results under the scrim never show
  // through the score, the grades, the actions or the layout note (#281).
  return (
    <article
      data-testid="clip-row"
      className={`grid grid-cols-1 items-start gap-4 ${
        inDialog
          ? "sm:grid-cols-[8.75rem_minmax(0,1fr)_auto] sm:gap-3"
          : "sm:grid-cols-[7rem_minmax(0,1fr)_auto] sm:gap-5"
      }`}
    >
      {header && (
        <div className="sm:col-span-3 sm:grid sm:grid-cols-subgrid">
          <div className="sm:col-start-2">{header}</div>
        </div>
      )}
      <div
        data-testid="clip-score-column"
        className={`hidden sm:block ${
          inDialog
            ? "rounded-card border border-border-strong bg-surface-panel px-3 py-2.5"
            : "pt-1"
        }`}
      >
        <ScorePanel candidate={candidate} score={score} warnings={warnings} />
      </div>
      <div className="sm:hidden">
        <ScorePanel
          candidate={candidate}
          score={score}
          warnings={warnings}
          layout="row"
        />
      </div>

      <div
        className={`flex min-w-0 gap-4 rounded-card border p-2.5 pr-4 ${
          inDialog
            ? "border-border-strong bg-surface-panel"
            : "border-border-subtle"
        }`}
      >
        <ClipPlayer
          key={candidate.candidate_id}
          candidate={candidate}
          clip={clip}
          onRetry={() => onRetry(candidate)}
          onRender={onRender ? () => onRender(candidate) : undefined}
          // Its own height, not the text column's: a 9:16 frame at any width (#281).
          className={`self-start ${inDialog ? "w-32 sm:w-44" : "w-28 sm:w-[7.75rem]"}`}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2.5 py-1">
          <h3
            id={titleId}
            className="text-label font-semibold text-pretty break-words text-ink-primary"
          >
            <span className="text-ink-secondary tabular-nums">
              #{candidate.rank}
            </span>{" "}
            {titleFor(candidate)}
          </h3>
          <div className="h-px bg-border-subtle" aria-hidden="true" />
          <StreamPosition candidate={candidate} videoId={vod.video_id} />
          <p className="text-sm text-pretty break-words text-ink-secondary">
            {reasonFor(candidate)}
          </p>
          {details.length > 0 && (
            <ul
              aria-label="Signals"
              className="flex flex-col gap-1 text-sm text-ink-secondary"
            >
              {details.map((item, index) => (
                <li
                  key={`${item.kind}-${index}`}
                  className="text-pretty break-words"
                >
                  <span className="font-medium">{item.label}</span>
                  <span aria-hidden="true"> · </span>
                  <span className="sr-only">:</span> {item.detail}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div
        data-testid="clip-actions-column"
        className={`flex min-w-0 flex-col gap-2 sm:max-w-44 ${
          inDialog
            ? "sm:rounded-card sm:border sm:border-border-strong sm:bg-surface-panel sm:p-1.5"
            : ""
        }`}
      >
        <ClipTextActions
          key={candidate.candidate_id}
          jobId={jobId}
          candidate={candidate}
          clip={clip}
          vod={vod}
          onRender={onRender}
        />
        {layoutNote && (
          <p
            data-testid="clip-layout-note"
            className="px-2.5 pb-1 text-sm text-pretty text-ink-secondary"
          >
            {layoutNote}
          </p>
        )}
      </div>
    </article>
  );
});
