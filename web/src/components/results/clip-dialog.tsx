"use client";

// The clip pop-up: one clip's list row in a dialog over the results, with previous/next buttons
// and ↑/↓ keys to step through the clips, and Escape or ✕ to close. The results screen keeps the
// open clip in the URL (`?clip=<candidate_id>`), so it can be shared and survives a reload.

import { useEffect, useId, useRef } from "react";

import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { ArrowDownIcon, ArrowUpIcon, CloseIcon } from "@/components/ui/icons";
import type { Candidate } from "@/lib/api/types";

import { ClipRow, type ClipRowProps } from "./clip-row";

const EDGE =
  "aria-disabled:cursor-not-allowed aria-disabled:opacity-45 aria-disabled:hover:bg-surface-control";

/** Whether a key press belongs to a control that uses the arrow keys itself. */
function arrowsBelongTo(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      "video, audio, input, textarea, select, [role='menu'], [role='slider'], [role='listbox'], [contenteditable='true']",
    ),
  );
}

export function ClipDialog({
  sequence,
  index,
  onNavigate,
  onClose,
  ...row
}: Omit<ClipRowProps, "variant" | "titleId"> & {
  /** The clips the arrows step through, in order. */
  sequence: readonly Candidate[];
  /** Where `candidate` is in `sequence`. */
  index: number;
  onNavigate: (candidate: Candidate) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const previous = index > 0 ? sequence[index - 1] : null;
  const next = index < sequence.length - 1 ? sequence[index + 1] : null;
  // Kept in refs so the key listener is added once.
  const navRef = useRef({ previous, next, onNavigate });
  useEffect(() => {
    navRef.current = { previous, next, onNavigate };
  });

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      if (arrowsBelongTo(event.target)) return;
      const { previous, next, onNavigate } = navRef.current;
      const target = event.key === "ArrowUp" ? previous : next;
      event.preventDefault();
      if (target) onNavigate(target);
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);

  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      size="lg"
      className="sm:max-w-4xl!"
    >
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-2.5 sm:px-5">
        <p
          className="text-xs text-ink-tertiary tabular-nums"
          aria-live="polite"
        >
          Clip {index + 1} of {sequence.length}
        </p>
        <div className="flex items-center gap-1">
          {/* aria-disabled, not disabled: the button keeps focus at the first or last clip. */}
          <IconButton
            label="Previous clip"
            variant="control"
            aria-disabled={!previous}
            className={EDGE}
            onClick={() => previous && onNavigate(previous)}
          >
            <ArrowUpIcon />
          </IconButton>
          <IconButton
            label="Next clip"
            variant="control"
            aria-disabled={!next}
            className={EDGE}
            onClick={() => next && onNavigate(next)}
          >
            <ArrowDownIcon />
          </IconButton>
          <IconButton label="Close" variant="control" onClick={onClose}>
            <CloseIcon />
          </IconButton>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <ClipRow
          key={row.candidate.candidate_id}
          {...row}
          variant="dialog"
          titleId={titleId}
        />
      </div>
    </Dialog>
  );
}
