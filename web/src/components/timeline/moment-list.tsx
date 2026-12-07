"use client";

// The top moments in stream order, beside the player on a wide screen and under the timeline on a
// phone (#309). A row plays its moment in the player; the clip icon opens its clip pop-up. The
// row under the playhead is marked, with moving bars while the player plays.

import { useEffect, useRef } from "react";

import { IconButton } from "@/components/ui/icon-button";
import type { Candidate } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import { titleFor } from "@/lib/reason";

import { OpenClipIcon } from "./icons";
import { MomentScore, PlayingBars, RankBadge } from "./moment-badge";

/** Room kept above and below the current row when the list scrolls to it. */
const ROW_MARGIN_PX = 8;

/**
 * Scroll `list` (its own scroll only, never the page) the least that shows `row` whole. Nothing
 * happens when the list doesn't scroll (a phone, where it runs on under the timeline).
 */
export function keepRowInView(list: HTMLElement, row: HTMLElement): void {
  if (list.scrollHeight <= list.clientHeight) return;
  const listBox = list.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();
  const top = rowBox.top - listBox.top + list.scrollTop;
  const bottom = top + rowBox.height;
  if (top - ROW_MARGIN_PX < list.scrollTop) {
    list.scrollTop = Math.max(0, top - ROW_MARGIN_PX);
  } else if (bottom + ROW_MARGIN_PX > list.scrollTop + list.clientHeight) {
    list.scrollTop = bottom + ROW_MARGIN_PX - list.clientHeight;
  }
}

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
  // The moment under the playhead stays in view as the playhead moves on through the stream.
  const listRef = useRef<HTMLOListElement | null>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list || currentId === null) return;
    const row = Array.from(
      list.querySelectorAll<HTMLElement>("[data-moment-row]"),
    ).find((element) => element.dataset.momentRow === currentId);
    if (row) keepRowInView(list, row);
  }, [currentId]);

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
        {/* Scrolls on its own beside the player; at its ends the wheel moves the page on (no
            overscroll containment), so it never traps the wheel. */}
        <ol
          ref={listRef}
          role="list"
          data-testid="moment-list-rows"
          className="flex min-h-0 flex-col overflow-y-auto lg:flex-1"
        >
          {moments.map((candidate) => {
            const current = candidate.candidate_id === currentId;
            const selected = candidate.candidate_id === selectedId;
            return (
              <li
                key={candidate.candidate_id}
                data-moment-row={candidate.candidate_id}
                // The sample tour (#347) points at a clip in this view too.
                data-tour-candidate={candidate.candidate_id}
                data-tour-rank={candidate.rank}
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
