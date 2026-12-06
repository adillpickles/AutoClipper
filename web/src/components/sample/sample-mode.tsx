"use client";

// Sample mode's own pieces (#347): the "do this in the app" note and the guided tour. The root
// layout renders them only in sample mode (Settings → Help restarts the tour).

import { Suspense, useId, useRef, useSyncExternalStore } from "react";

import { Button, buttonClasses } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { DownloadIcon } from "@/components/ui/icons";
import {
  closeSampleNote,
  DOWNLOAD_URL,
  SAMPLE_NOTES,
  sampleNote,
  subscribeSampleNote,
} from "@/lib/sample-mode";

import { SampleTour } from "./sample-tour";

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
