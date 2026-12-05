"use client";

// The results toolbar: Grid / List / Timeline and "Top 10 · 7 ready" on the left; on the right
// the warnings (an icon with a count that opens a list, never a banner), "Highlights video" and
// "Download ▾". Re-analyze and the VOD on Twitch are in the page's header, beside the VOD.

import {
  ArchiveDownloadMenu,
  ArchiveStatusText,
  useArchiveDownloads,
} from "@/components/archive-downloads";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { InfoTip } from "@/components/ui/info-tip";
import {
  FilmIcon,
  GridIcon,
  ListIcon,
  TimelineIcon,
  WarningIcon,
} from "@/components/ui/icons";
import { Popover } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/progress";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { Tooltip } from "@/components/ui/tooltip";
import { formatTime } from "@/lib/format";
import { PHONE_QUERY, useMediaQuery } from "@/lib/use-media-query";

export type ResultsView = "grid" | "list" | "timeline";

export const RESULTS_VIEWS: readonly ResultsView[] = [
  "grid",
  "list",
  "timeline",
];

const VIEW_OPTIONS = [
  { value: "grid", label: "Grid", icon: <GridIcon /> },
  { value: "list", label: "List", icon: <ListIcon /> },
  { value: "timeline", label: "Timeline", icon: <TimelineIcon /> },
] as const;

/** One thing the user should know about this result (an analysis warning, a captions note). */
export interface ResultsNote {
  key: string;
  message: string;
}

/** A note as a sentence: the server's messages don't all end with a full stop. */
function sentence(message: string): string {
  const text = message.trim();
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function WarningsButton({ notes }: { notes: readonly ResultsNote[] }) {
  const label = `${notes.length} ${notes.length === 1 ? "warning" : "warnings"}`;
  return (
    <Popover
      label="Warnings"
      align="end"
      className="w-80 max-w-[calc(100vw-2rem)]"
      trigger={(props) => (
        <Tooltip content={label}>
          <button
            type="button"
            aria-label={label}
            {...props}
            className={`inline-flex h-8 items-center gap-1 rounded-pill px-2.5 text-sm font-medium text-status-warning transition-colors hover:bg-surface-control aria-expanded:bg-surface-control ${FOCUS_RING}`}
          >
            <WarningIcon className="size-4" />
            <span className="tabular-nums">{notes.length}</span>
          </button>
        </Tooltip>
      )}
    >
      <ul className="flex flex-col gap-2.5 text-sm text-ink-secondary">
        {notes.map((note) => (
          <li key={note.key} className="flex items-start gap-2">
            <WarningIcon className="mt-0.5 size-3.5 shrink-0 text-status-warning" />
            <span className="text-pretty">{sentence(note.message)}</span>
          </li>
        ))}
      </ul>
    </Popover>
  );
}

export function ResultsToolbar({
  jobId,
  view,
  onViewChange,
  shown,
  ready,
  rendering,
  notes,
  highlightsReadyS = null,
  curation = null,
  onOpenHighlights,
}: {
  jobId: string;
  view: ResultsView;
  onViewChange: (view: ResultsView) => void;
  /** Clips on screen (the top 10, or fewer). 0 hides the view toggle. */
  shown: number;
  ready: number;
  /** Clips still on their way (queued or rendering): "Rendering" shows while there are any. */
  rendering: number;
  notes: readonly ResultsNote[];
  /** The length of the job's finished highlights video, or null when it has none yet. */
  highlightsReadyS?: number | null;
  /** Sample mode curation note when some top clips were hidden for language (#347). */
  curation?: { top: number; label: string } | null;
  onOpenHighlights: () => void;
}) {
  const archives = useArchiveDownloads(jobId);
  const phone = useMediaQuery(PHONE_QUERY);
  return (
    <div className="flex flex-col gap-2">
      <div
        data-tour="results-toolbar"
        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {shown > 0 && (
            <SegmentedToggle
              label="View"
              iconOnly
              options={VIEW_OPTIONS}
              value={view}
              onChange={onViewChange}
            />
          )}
          <p
            data-testid="results-count"
            aria-live="polite"
            className="text-sm whitespace-nowrap text-ink-secondary tabular-nums"
          >
            {shown === 0 ? (
              "No moments"
            ) : (
              <>
                {curation && curation.top > shown
                  ? `${shown} of top ${curation.top}`
                  : `Top ${shown}`}
                <span aria-hidden="true" className="text-ink-tertiary">
                  {" "}
                  ·{" "}
                </span>
                <span className="sr-only">,</span> {ready} ready
                {rendering > 0 && (
                  // Just after the analysis the clips still render: say so beside "0 ready".
                  <>
                    <span aria-hidden="true" className="text-ink-tertiary">
                      {" "}
                      ·{" "}
                    </span>
                    <span className="sr-only">,</span>
                    <span className="inline-flex items-center gap-1.5 align-bottom">
                      <Spinner className="size-3.5" />
                      Rendering
                    </span>
                  </>
                )}
              </>
            )}
          </p>
          {shown > 0 && (
            // The rank and the ring's score can disagree (docs/ml/scores-and-grades.md § 3).
            <InfoTip label="How clips are ranked" className="-ml-2">
              <span className="flex flex-col gap-2">
                <span className="font-medium text-ink-primary">
                  Best first, from #1.
                </span>
                <span>
                  The rank comes from how much chat and audio spiked, with
                  greetings, goodbyes and silent stretches weighed down, so it
                  works on a stream nobody has clipped yet.
                </span>
                <span>
                  The ring is the moment&apos;s score (0–100): how strongly
                  chat, audio and viewer clips stood out. Viewer clips count in
                  the score but not the rank, so a lower clip can score higher.
                </span>
              </span>
            </InfoTip>
          )}
          {curation && (
            <p
              data-testid="sample-curation"
              className="rounded-pill bg-surface-control px-2.5 py-0.5 text-2xs font-medium text-ink-secondary"
            >
              {curation.label}
            </p>
          )}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {notes.length > 0 && <WarningsButton notes={notes} />}
          {shown > 0 && (
            <>
              {/* Icon-only with a tooltip on a phone, so the toolbar fits on two rows. */}
              <Tooltip
                content={
                  highlightsReadyS === null
                    ? "Highlights video"
                    : "Highlights video · ready"
                }
                disabled={!phone}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onOpenHighlights}
                  className="relative max-sm:w-8 max-sm:px-0"
                >
                  <FilmIcon />
                  <span className="max-sm:sr-only">Highlights video</span>
                  {highlightsReadyS !== null && (
                    // A finished video: a green dot and its length (a dot alone on a phone).
                    // Drawn only, so the button keeps its name.
                    <span
                      aria-hidden="true"
                      data-testid="highlights-ready"
                      className="inline-flex items-center gap-1 text-xs text-ink-tertiary tabular-nums max-sm:absolute max-sm:top-1 max-sm:right-1"
                    >
                      <span className="size-1.5 rounded-full bg-status-done" />
                      <span className="max-sm:hidden">
                        {formatTime(highlightsReadyS)}
                      </span>
                    </span>
                  )}
                </Button>
              </Tooltip>
              <ArchiveDownloadMenu
                busy={archives.busy}
                highlightsReady={highlightsReadyS !== null}
                onDownload={(kind) => void archives.download(kind)}
              />
            </>
          )}
        </div>
      </div>
      <ArchiveStatusText status={archives.status} />
    </div>
  );
}
