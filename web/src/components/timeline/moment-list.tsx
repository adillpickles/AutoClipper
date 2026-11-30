"use client";

// The top moments in stream order, beside the player on a wide screen and under the timeline on a
// phone (#309). A row plays its moment in the player; the clip icon opens its clip pop-up. The
// row under the playhead is marked, with moving bars while the player plays.

import { IconButton } from "@/components/ui/icon-button";
import type { Candidate } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import { titleFor } from "@/lib/reason";

import { OpenClipIcon } from "./icons";
import { MomentScore, PlayingBars, RankBadge } from "./moment-badge";

export function MomentList({
  moments,
  currentId,
  selectedId,
  playing,
  scores,
  headingId,
  onPlay,
  onOpen,
  className = "",
}: {
  /** The top moments, in stream order. */
  moments: readonly Candidate[];
  /** The moment under the playhead. */
  currentId: string | null;
  /** The moment whose clip pop-up is open. */
  selectedId: string | null;
  playing: boolean;
  scores?: ReadonlyMap<string, number>;
  headingId: string;
  onPlay: (candidate: Candidate) => void;
  onOpen: (candidate: Candidate) => void;
  className?: string;
}) {
  return (
    <section
      aria-labelledby={headingId}
      data-testid="moment-list"
      className={`min-w-0 ${className}`}
    >
      <div className="flex min-h-0 flex-col gap-1 lg:absolute lg:inset-0">
        <h2
          id={headingId}
          className="px-2 text-sm font-semibold text-ink-primary"
        >
          Top moments{" "}
          <span className="font-normal text-ink-tertiary">in stream order</span>
        </h2>
        <ol
          role="list"
          className="flex min-h-0 flex-col overflow-y-auto overscroll-contain lg:flex-1"
        >
          {moments.map((candidate) => {
            const current = candidate.candidate_id === currentId;
            const selected = candidate.candidate_id === selectedId;
            return (
              <li
                key={candidate.candidate_id}
                data-moment-row={candidate.candidate_id}
                data-current={current ? "true" : undefined}
                className={`group relative flex items-center gap-1 rounded-control pr-1 transition-colors ${
                  current
                    ? "bg-accent-soft"
                    : selected
                      ? "bg-surface-control"
                      : "hover:bg-surface-control"
                }`}
              >
                {current && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-1.5 left-0 w-0.5 rounded-pill bg-accent"
                  />
                )}
                <button
                  type="button"
                  aria-current={current ? "true" : undefined}
                  aria-label={`Play moment ${candidate.rank} from ${formatTime(
                    candidate.start_s,
                  )}: ${titleFor(candidate)}`}
                  onClick={() => onPlay(candidate)}
                  className="grid min-w-0 flex-1 grid-cols-[1.75rem_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-control py-2 pl-2 text-left focus-visible:outline-2 focus-visible:outline-focus-ring"
                >
                  <RankBadge rank={candidate.rank} />
                  <span className="flex min-w-0 flex-col">
                    <span
                      className={`truncate text-sm font-medium ${
                        current ? "text-accent-soft-ink" : "text-ink-primary"
                      }`}
                    >
                      {titleFor(candidate)}
                    </span>
                    <span className="flex items-center gap-1.5 text-xs text-ink-tertiary tabular-nums">
                      {formatTime(candidate.start_s)}
                      {current && playing && (
                        <PlayingBars className="text-accent" />
                      )}
                    </span>
                  </span>
                  <MomentScore
                    value={scores?.get(candidate.candidate_id)}
                    className="text-sm"
                  />
                </button>
                <IconButton
                  label={`Open clip ${candidate.rank}`}
                  size="sm"
                  tooltipSide="left"
                  onClick={() => onOpen(candidate)}
                >
                  <OpenClipIcon />
                </IconButton>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
