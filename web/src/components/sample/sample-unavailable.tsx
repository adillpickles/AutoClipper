import type { ReactNode } from "react";

import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { DownloadIcon } from "@/components/ui/icons";
import {
  DOWNLOAD_URL,
  SAMPLE_NOTES,
  type SampleAction,
} from "@/lib/sample-mode";

/**
 * A whole page that needs the app, in sample mode (#347): what it does there, and the download.
 * Used by Channels and unsupported `/new` setup URLs.
 */
export function SampleUnavailable({
  action,
  secondaryAction,
}: {
  action: SampleAction;
  secondaryAction?: ReactNode;
}) {
  const note = SAMPLE_NOTES[action];
  return (
    <EmptyState
      heading="h1"
      icon={<DownloadIcon />}
      title={note.title}
      description={note.body}
      action={
        <div className="flex flex-wrap items-center justify-center gap-2">
          <a href={DOWNLOAD_URL} className={buttonClasses()}>
            <DownloadIcon className="size-4" />
            Download AutoClipper
          </a>
          {secondaryAction}
        </div>
      }
    />
  );
}
