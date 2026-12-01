"use client";

// The row under the timeline's player (#309): previous moment, play, next moment and the time on
// the left; on the right, the moment under the playhead (rank, title, score and "Open clip"), or
// the next one to jump to when the playhead is between moments. Sound and fullscreen are here for
// preview files; Twitch's player has its own.

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { PauseIcon, PlayIcon } from "@/components/ui/icons";
import type { Candidate } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import { titleFor } from "@/lib/reason";

import {
  FullscreenIcon,
  MutedIcon,
  NextMomentIcon,
  OpenClipIcon,
  PreviousMomentIcon,
  VolumeIcon,
} from "./icons";
import { MomentScore, RankBadge } from "./moment-badge";

export function PlayerBar({
  timeS,
  endS,
  playing,
  canPlay,
  hasPrevious,
  hasNext,
  moment,
  nextMoment,
  scores,
  muted,
  onTogglePlay,
  onPrevious,
  onNext,
  onOpen,
  onJump,
  onToggleMute,
  onFullscreen,
}: {
  timeS: number;
  /** Where the track ends: the VOD's end, or the analyzed part's when zoomed to it. */
  endS: number;
  playing: boolean;
  canPlay: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  /** The best moment under the playhead. */
  moment: Candidate | null;
  /** The next top moment after the playhead, offered when none is under it. */
  nextMoment: Candidate | null;
  scores?: ReadonlyMap<string, number>;
  muted: boolean;
  onTogglePlay: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onOpen: (candidate: Candidate) => void;
  onJump: (candidate: Candidate) => void;
  /** Set when the player's sound can be switched here (preview files). */
  onToggleMute?: () => void;
  /** Set when the player can go fullscreen from here (preview files). */
  onFullscreen?: () => void;
}) {
  return (
    <div
      data-testid="player-bar"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2"
    >
      <div className="flex shrink-0 items-center gap-1">
        <IconButton
          label="Previous moment"
          onClick={onPrevious}
          disabled={!hasPrevious}
        >
          <PreviousMomentIcon />
        </IconButton>
        <IconButton
          label={playing ? "Pause" : "Play"}
          variant="control"
          size="lg"
          onClick={onTogglePlay}
          disabled={!canPlay}
          data-testid="player-play"
        >
          {playing ? <PauseIcon /> : <PlayIcon className="ml-0.5" />}
        </IconButton>
        <IconButton label="Next moment" onClick={onNext} disabled={!hasNext}>
          <NextMomentIcon />
        </IconButton>
        <p
          className="ml-1 font-mono text-sm whitespace-nowrap tabular-nums"
          data-testid="player-time"
        >
          <span className="text-ink-primary">{formatTime(timeS)}</span>
          <span className="text-ink-tertiary"> / {formatTime(endS)}</span>
        </p>
      </div>

      <div className="flex min-w-0 basis-full items-center justify-end gap-1 sm:flex-1 sm:basis-0">
        {moment ? (
          <div
            key={moment.candidate_id}
            data-testid="current-moment"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-pill bg-accent-soft py-1 pr-1 pl-1.5 motion-safe:animate-pop-in sm:flex-none"
          >
            <RankBadge rank={moment.rank} />
            <span className="min-w-0 truncate text-sm font-medium text-accent-soft-ink">
              <span className="sr-only">Moment {moment.rank}: </span>
              {titleFor(moment)}
            </span>
            <MomentScore
              value={scores?.get(moment.candidate_id)}
              className="text-sm"
            />
            <Button
              size="sm"
              onClick={() => onOpen(moment)}
              aria-label={`Open clip ${moment.rank}`}
              className="h-7 shrink-0 gap-1.5 rounded-pill px-2.5"
            >
              <OpenClipIcon className="size-3.5" />
              Open clip
            </Button>
          </div>
        ) : nextMoment ? (
          <button
            type="button"
            data-testid="next-moment"
            onClick={() => onJump(nextMoment)}
            aria-label={`Go to moment ${nextMoment.rank}, in ${formatTime(
              Math.max(0, nextMoment.start_s - timeS),
            )}: ${titleFor(nextMoment)}`}
            className="flex min-w-0 items-center gap-2 rounded-pill py-1 pr-2.5 pl-1.5 text-sm text-ink-secondary transition-colors hover:bg-surface-control hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-focus-ring"
          >
            <span className="shrink-0 text-ink-tertiary">Next</span>
            <RankBadge rank={nextMoment.rank} />
            <span className="min-w-0 truncate">{titleFor(nextMoment)}</span>
            <span className="shrink-0 text-ink-tertiary tabular-nums">
              in {formatTime(Math.max(0, nextMoment.start_s - timeS))}
            </span>
          </button>
        ) : null}
        {onToggleMute && (
          <IconButton label={muted ? "Unmute" : "Mute"} onClick={onToggleMute}>
            {muted ? <MutedIcon /> : <VolumeIcon />}
          </IconButton>
        )}
        {onFullscreen && (
          <IconButton label="Fullscreen" onClick={onFullscreen}>
            <FullscreenIcon />
          </IconButton>
        )}
      </div>
    </div>
  );
}
