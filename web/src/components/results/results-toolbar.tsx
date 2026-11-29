"use client";

// The results toolbar: Grid / List / Timeline and "Top 10 · 7 ready" on the left; on the right
// the warnings (an icon with a count that opens a list, never a banner), "Highlights video",
// "Download ▾" and ⋯ (Re-analyze, Open on Twitch).

import {
  ArchiveDownloadMenu,
  ArchiveStatusText,
  useArchiveDownloads,
} from "@/components/archive-downloads";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { iconButtonClasses } from "@/components/ui/icon-button";
import {
  ExternalLinkIcon,
  FilmIcon,
  GridIcon,
  ListIcon,
  MoreIcon,
  RefreshIcon,
  TimelineIcon,
  WarningIcon,
} from "@/components/ui/icons";
import { Menu, MenuItem } from "@/components/ui/menu";
import { Popover } from "@/components/ui/popover";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { Tooltip } from "@/components/ui/tooltip";
import { vodTimestampUrl } from "@/lib/share";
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
            <span className="text-pretty">{note.message}</span>
          </li>
        ))}
      </ul>
    </Popover>
  );
}

export function ResultsToolbar({
  jobId,
  videoId,
  view,
  onViewChange,
  shown,
  ready,
  notes,
  onOpenHighlights,
  onReanalyze,
}: {
  jobId: string;
  videoId: string;
  view: ResultsView;
  onViewChange: (view: ResultsView) => void;
  /** Clips on screen (the top 10, or fewer). 0 hides the view toggle. */
  shown: number;
  ready: number;
  notes: readonly ResultsNote[];
  onOpenHighlights: () => void;
  onReanalyze: () => void;
}) {
  const archives = useArchiveDownloads(jobId);
  const twitch = vodTimestampUrl(videoId);
  const phone = useMediaQuery(PHONE_QUERY);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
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
                Top {shown}
                <span aria-hidden="true" className="text-ink-tertiary">
                  {" "}
                  ·{" "}
                </span>
                <span className="sr-only">,</span> {ready} ready
              </>
            )}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1">
          {notes.length > 0 && <WarningsButton notes={notes} />}
          {shown > 0 && (
            <>
              {/* Icon-only with a tooltip on a phone, so the toolbar fits on two rows. */}
              <Tooltip content="Highlights video" disabled={!phone}>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onOpenHighlights}
                  className="max-sm:w-8 max-sm:px-0"
                >
                  <FilmIcon />
                  <span className="max-sm:sr-only">Highlights video</span>
                </Button>
              </Tooltip>
              <ArchiveDownloadMenu
                busy={archives.busy}
                onDownload={(kind) => void archives.download(kind)}
              />
            </>
          )}
          <Menu
            label="More actions"
            trigger={(props) => (
              <Tooltip content="More">
                <button
                  type="button"
                  aria-label="More actions"
                  {...props}
                  className={iconButtonClasses()}
                >
                  <MoreIcon />
                </button>
              </Tooltip>
            )}
          >
            <MenuItem
              icon={<RefreshIcon className="size-4" />}
              onSelect={onReanalyze}
            >
              Re-analyze…
            </MenuItem>
            {twitch && (
              <MenuItem
                icon={<ExternalLinkIcon className="size-4" />}
                href={twitch}
                external
              >
                Open on Twitch
              </MenuItem>
            )}
          </Menu>
        </div>
      </div>
      <ArchiveStatusText status={archives.status} />
    </div>
  );
}
