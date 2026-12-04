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
 * The Channels page shows it in place of the channels.
 */
export function SampleUnavailable({ action }: { action: SampleAction }) {
  const note = SAMPLE_NOTES[action];
  return (
    <EmptyState
      heading="h1"
      icon={<DownloadIcon />}
      title={note.title}
      description={note.body}
      action={
        <a href={DOWNLOAD_URL} className={buttonClasses()}>
          <DownloadIcon className="size-4" />
          Download AutoClipper
        </a>
      }
    />
  );
}
