"use client";

// Sample mode's own pieces (#347): the slim banner over every page, the "do this in the app"
// note, and the guided tour. The root layout renders them only in sample mode.

import { Suspense, useId, useRef, useSyncExternalStore } from "react";

import { Button, buttonClasses, FOCUS_RING } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { DownloadIcon } from "@/components/ui/icons";
import {
  closeSampleNote,
  DOWNLOAD_URL,
  SAMPLE_NOTES,
  sampleNote,
  startSampleTour,
  subscribeSampleNote,
} from "@/lib/sample-mode";

import { SampleTour } from "./sample-tour";

/** The banner's height, as `--sample-banner-h` on `<html>` (pages that fit the screen use it). */
export const SAMPLE_BANNER_HEIGHT = "2.25rem";

/** "Sample mode · download AutoClipper to analyze your own streams", and the tour. */
export function SampleBanner() {
  return (
    <div
      role="region"
      aria-label="Sample mode"
      className="relative z-40 flex h-[var(--sample-banner-h,2.25rem)] shrink-0 items-center justify-center gap-3 border-b border-border-subtle bg-surface-sidebar px-3 text-sm text-ink-secondary"
    >
      <p className="min-w-0 truncate">
        <span className="font-medium text-ink-primary">Sample mode</span>
        <span aria-hidden="true"> · </span>
        <a
          href={DOWNLOAD_URL}
          className={`rounded-[3px] font-medium text-ink-primary underline decoration-ink-tertiary/60 underline-offset-[3px] hover:decoration-ink-primary ${FOCUS_RING}`}
        >
          download AutoClipper
        </a>
        <span className="max-sm:hidden"> to analyze your own streams</span>
      </p>
      <button
        type="button"
        data-tour-trigger=""
        onClick={startSampleTour}
        className={`shrink-0 rounded-pill px-2.5 py-1 text-2xs font-medium text-ink-primary ring-1 ring-border-strong transition-colors hover:bg-surface-control ${FOCUS_RING}`}
      >
        Take the tour
      </button>
    </div>
  );
}

/** The note an action that needs the app opens (`blockInSample`). */
export function SampleNote() {
  const action = useSyncExternalStore(
    subscribeSampleNote,
    sampleNote,
    () => null,
  );
  const titleId = useId();
  const bodyId = useId();
  const downloadRef = useRef<HTMLAnchorElement | null>(null);
  if (action === null) return null;
  const note = SAMPLE_NOTES[action];
  return (
    <Dialog
      labelledBy={titleId}
      describedBy={bodyId}
      onClose={closeSampleNote}
      initialFocus={downloadRef}
    >
      <div data-testid="sample-note" data-action={action}>
        <DialogHeader
          titleId={titleId}
          title={note.title}
          description={note.body}
          descriptionId={bodyId}
          onClose={closeSampleNote}
        />
        <div className="flex flex-wrap justify-end gap-2 px-5 pt-2 pb-5 sm:px-6">
          <Button variant="secondary" onClick={closeSampleNote}>
            Keep exploring
          </Button>
          <a ref={downloadRef} href={DOWNLOAD_URL} className={buttonClasses()}>
            <DownloadIcon className="size-4" />
            Download AutoClipper
          </a>
        </div>
      </div>
    </Dialog>
  );
}

/** What sample mode puts over every page: the note and the tour. */
export function SampleOverlays() {
  return (
    <>
      <SampleNote />
      {/* The tour reads the URL's query, which needs a Suspense boundary. */}
      <Suspense fallback={null}>
        <SampleTour />
      </Suspense>
    </>
  );
}
