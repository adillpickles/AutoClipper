"use client";

// The sample tour's way in (#347): a small card that asks a first visitor (or `?tour=1`, the
// landing page's Try button) whether they'd like the tour, and the slim bar a visitor who said
// "Maybe later" keeps at the top of the page until they take it or close it. `SampleTour` decides
// when each shows.

import { useEffect, useId, useRef, type KeyboardEvent } from "react";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { CloseIcon } from "@/components/ui/icons";

/** The welcome card: one line, "Take the tour" and "Maybe later". */
export function SampleWelcome({
  onTake,
  onLater,
}: {
  onTake: () => void;
  onLater: () => void;
}) {
  const lineId = useId();
  const takeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    takeRef.current?.focus({ preventScroll: true });
  }, []);
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onLater();
  }
  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-labelledby={lineId}
      data-testid="sample-welcome"
      onKeyDown={handleKeyDown}
      className="fixed inset-x-3 bottom-3 z-[70] flex flex-col gap-4 rounded-card border border-border-strong bg-surface-elevated p-4 text-ink-primary motion-safe:animate-tour-card-in sm:inset-x-auto sm:right-6 sm:bottom-6 sm:w-[22rem]"
    >
      <p id={lineId} className="text-label leading-6 font-semibold text-pretty">
        Want a quick tour? See how a stream becomes ready-to-post clips.
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onLater}>
          Maybe later
        </Button>
        <Button ref={takeRef} size="sm" onClick={onTake}>
          Take the tour
        </Button>
      </div>
    </div>
  );
}

/** The slim bar at the top of the page: start the tour, or close the bar for good. */
export function SampleTourBanner({
  onTake,
  onDismiss,
}: {
  onTake: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="region"
      aria-label="Tour"
      data-testid="sample-tour-banner"
      className="relative flex h-11 shrink-0 items-center justify-center gap-3 border-b border-border-subtle bg-surface-elevated px-3 text-sm text-ink-secondary motion-safe:animate-scrim-in sm:px-5"
    >
      <p className="min-w-0 truncate">
        New here?
        <span className="max-sm:hidden"> A quick tour shows how it works.</span>
      </p>
      <Button variant="secondary" size="sm" onClick={onTake}>
        Take the tour
      </Button>
      <IconButton
        label="Dismiss"
        size="sm"
        tooltip={false}
        className="absolute right-2 sm:right-3"
        onClick={onDismiss}
      >
        <CloseIcon />
      </IconButton>
    </div>
  );
}
