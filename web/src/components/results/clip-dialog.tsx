"use client";

// The clip pop-up: one card centred on a dark scrim (the whole screen below 1024px), with the
// clip big on the left and everything about it beside it (`ClipRow variant="dialog"`). ↑ ↓ ✕ sit
// at the card's top as round buttons, the ↑/↓ keys step through the clips, and Escape or ✕
// closes it. The results screen keeps the open clip in the URL (`?clip=<candidate_id>`), so it
// can be shared and survives a reload, and Back closes it.

import { useEffect, useId, useRef } from "react";

import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { ArrowDownIcon, ArrowUpIcon, CloseIcon } from "@/components/ui/icons";
import type { Candidate } from "@/lib/api/types";

import { ClipRow, type ClipRowProps } from "./clip-row";

const EDGE =
  "aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-surface-control";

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
}: Omit<ClipRowProps, "variant" | "titleId" | "header"> & {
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

  const header = (
    <div className="flex items-center justify-between gap-3">
      <p className="text-sm text-ink-secondary tabular-nums" aria-live="polite">
        Clip {index + 1} of {sequence.length}
      </p>
      <div className="-mr-1 flex items-center gap-1.5">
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
        <IconButton
          label="Close"
          variant="control"
          data-dialog-close=""
          onClick={onClose}
        >
          <CloseIcon />
        </IconButton>
      </div>
    </div>
  );

  return (
    <Dialog labelledBy={titleId} onClose={onClose} variant="media">
      {/* Not keyed by the clip: the ↑ ↓ ✕ buttons keep focus while stepping. The row keys its
          player and actions by clip instead. */}
      <ClipRow {...row} variant="dialog" titleId={titleId} header={header} />
    </Dialog>
  );
}
