"use client";

// One clip in the list view and in the clip pop-up: the score and grades, the 9:16 player, the
// title, where it is in the stream (with a link to that moment on Twitch), the reason and the
// signals behind it, and Download, Share and Edit.

import { memo } from "react";

import { iconButtonClasses } from "@/components/ui/icon-button";
import { ExternalLinkIcon } from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";
import type { Candidate, VodSummary } from "@/lib/api/types";
import type { ClipExport } from "@/lib/clip-export";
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
  /** `list` draws the player and text in a bordered panel; `dialog` leaves it out. */
  variant?: "list" | "dialog";
  /** Id for the title, so a dialog can be labelled by it. */
  titleId?: string;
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
    <p className="flex items-center gap-1 text-xs text-ink-secondary tabular-nums">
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
  variant = "list",
  titleId,
}: ClipRowProps) {
  const details = signalDetailsFor(candidate);
  const inDialog = variant === "dialog";
  return (
    <article
      data-testid="clip-row"
      className="grid grid-cols-1 items-start gap-4 sm:grid-cols-[7rem_minmax(0,1fr)_auto] sm:gap-5"
    >
      <div className="hidden pt-1 sm:block">
        <ScorePanel candidate={candidate} score={score} />
      </div>
      <div className="sm:hidden">
        <ScorePanel candidate={candidate} score={score} layout="row" />
      </div>

      <div
        className={`flex min-w-0 gap-4 ${
          inDialog ? "" : "rounded-card border border-border-subtle p-2.5 pr-4"
        }`}
      >
        <ClipPlayer
          candidate={candidate}
          clip={clip}
          onRetry={() => onRetry(candidate)}
          className={inDialog ? "w-32 sm:w-44" : "w-28 sm:w-[7.75rem]"}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2.5 py-1">
          <h3
            id={titleId}
            className="text-label font-semibold text-pretty break-words text-ink-primary"
          >
            <span className="text-ink-tertiary tabular-nums">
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
              className="flex flex-col gap-1 text-xs text-ink-tertiary"
            >
              {details.map((item, index) => (
                <li
                  key={`${item.kind}-${index}`}
                  className="text-pretty break-words"
                >
                  <span className="text-ink-secondary">{item.label}</span>
                  <span aria-hidden="true"> · </span>
                  <span className="sr-only">:</span> {item.detail}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <ClipTextActions
        jobId={jobId}
        candidate={candidate}
        clip={clip}
        vod={vod}
      />
    </article>
  );
});
