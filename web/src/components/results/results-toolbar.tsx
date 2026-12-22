"use client";

// The results toolbar: Grid / List / Timeline and "Top 10 · 7 ready" on the left; on the right
// the warnings (an icon with a count that opens a list, never a banner), "Highlights video" and
// "Download ▾". Re-analyze and the VOD on Twitch are in the page's header, beside the VOD.
// The highlights button carries its video's state (#352): queued, rendering with its share,
// ready with its length, or failed, so a render keeps showing after its dialog is closed.

import {
  ArchiveDownloadMenu,
  ArchiveStatusText,
  useArchiveDownloads,
} from "@/components/archive-downloads";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { InfoTip } from "@/components/ui/info-tip";
import {
  ClockIcon,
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
import type { HighlightsStatus } from "./use-finished-highlights";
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
            <span className="min-w-0 text-pretty break-words">
              {sentence(note.message)}
            </span>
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
  highlights = highlightsReadyS === null
    ? { kind: "none" }
    : { kind: "ready", durationS: highlightsReadyS },
  onOpenHighlights,
  rankedBy,
  withChat = false,
  rankedByModel = false,
  ratingFollowsRank = false,
}: {
  jobId: string;
  view: ResultsView;
  onViewChange: (view: ResultsView) => void;
  /** Clips on screen (the job's clip count, or fewer). 0 hides the view toggle. */
  shown: number;
  ready: number;
  /** Clips still on their way (queued or rendering): "Rendering" shows while there are any. */
  rendering: number;
  notes: readonly ResultsNote[];
  /**
   * What ranked a YouTube video's clips: `most_replayed`, or without that data `chat_loudness`
   * (a live replay with chat) or `loudness`.
   */
  rankedBy?: "most_replayed" | "chat_loudness" | "loudness";
  /** The YouTube video came with live chat, which counts in the moments' scores. */
  withChat?: boolean;
  /** The trained model ranked the result (`scorer.kind` `trained_model`, #47). */
  rankedByModel?: boolean;
  /**
   * The ring is the model's rating, which follows the rank (`display_score_is_model_rating`).
   * Otherwise it's the grade-based score, which can disagree with the rank.
   */
  ratingFollowsRank?: boolean;
  /** The length of the job's finished highlights video, or null when it has none yet. */
  highlightsReadyS?: number | null;
  /** The highlights video's state for its button; by default ready when `highlightsReadyS` is. */
  highlights?: HighlightsStatus;
  onOpenHighlights: () => void;
}) {
  const archives = useArchiveDownloads(jobId);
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
            // What ranks the clips and what the ring is (docs/ml/scores-and-grades.md § 3).
            <InfoTip label="How clips are ranked" className="-ml-2">
              <span className="flex flex-col gap-2">
                <span className="font-medium text-ink-primary">
                  Best first, from #1.
                </span>
                <span>
                  {rankedBy === "most_replayed"
                    ? "The rank comes from YouTube's Most replayed data: the parts viewers went back to the most come first."
                    : rankedBy === "chat_loudness"
                      ? "YouTube has no Most replayed data for this video, so the moments where chat and audio spiked most come first."
                      : rankedBy === "loudness"
                        ? "YouTube has no Most replayed data for this video, so its loudest moments come first."
                        : rankedByModel
                          ? "A model trained on the moments viewers clip rates every moment from how chat and audio moved, so it works on a stream nobody has clipped yet."
                          : "The rank comes from how much chat and audio spiked, with greetings, goodbyes and silent stretches weighed down, so it works on a stream nobody has clipped yet."}
                </span>
                <span>
                  {rankedBy === "most_replayed"
                    ? withChat
                      ? "The ring is the moment's score (0–100): how much it was replayed, how busy chat was and how loud it got."
                      : "The ring is the moment's score (0–100): how much it was replayed and how loud it got."
                    : rankedBy === "chat_loudness"
                      ? "The ring is the moment's score (0–100): how strongly chat and audio stood out."
                      : rankedBy === "loudness"
                        ? "The ring is the moment's score (0–100): how loud it got."
                        : ratingFollowsRank
                          ? "The ring is the model's overall rating (0–100): 100 is this stream's strongest moment, so it follows the rank. The letters describe the chat, audio and viewer clips signals on their own."
                          : "The ring is the moment's score (0–100): how strongly chat, audio and viewer clips stood out. Viewer clips count in the score but not the rank, so a lower clip can score higher."}
                </span>
              </span>
            </InfoTip>
          )}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {notes.length > 0 && <WarningsButton notes={notes} />}
          {shown > 0 && (
            <>
              {/* Icon-only with a tooltip on a phone, so the toolbar fits on two rows. */}
              <Tooltip
                content={`Highlights video${HIGHLIGHTS_TIP[highlights.kind]}`}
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
                  <HighlightsMark status={highlights} />
                </Button>
              </Tooltip>
              {/* Said once per change of state (not every percent), outside the button so it
                  keeps its name. */}
              <span role="status" className="sr-only">
                {HIGHLIGHTS_ANNOUNCEMENT[highlights.kind]}
              </span>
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

const HIGHLIGHTS_TIP: Record<HighlightsStatus["kind"], string> = {
  none: "",
  queued: " · queued",
  rendering: " · rendering",
  ready: " · ready",
  failed: " · failed",
};

const HIGHLIGHTS_ANNOUNCEMENT: Record<HighlightsStatus["kind"], string> = {
  none: "",
  queued: "Highlights video queued",
  rendering: "Highlights video rendering",
  ready: "Highlights video ready",
  failed: "Highlights video failed",
};

/**
 * The highlights video's state on its button, drawn only (the button keeps its name): a clock
 * and "Queued", a spinner and the share done, a green dot and the length, or a red dot. On a
 * phone, where the button is an icon, just the dot or spinner in its corner.
 */
function HighlightsMark({ status }: { status: HighlightsStatus }) {
  if (status.kind === "none") return null;
  const corner =
    "inline-flex items-center gap-1 text-xs tabular-nums max-sm:absolute";
  switch (status.kind) {
    case "queued":
      return (
        <span
          aria-hidden="true"
          data-testid="highlights-status"
          data-state="queued"
          className={`${corner} text-ink-tertiary max-sm:-top-0.5 max-sm:-right-0.5`}
        >
          <ClockIcon className="size-3.5 max-sm:size-2.5" />
          <span className="max-sm:hidden">Queued</span>
        </span>
      );
    case "rendering":
      return (
        <span
          aria-hidden="true"
          data-testid="highlights-status"
          data-state="rendering"
          className={`${corner} text-ink-secondary max-sm:-top-0.5 max-sm:-right-0.5`}
        >
          <Spinner className="size-3.5 max-sm:size-2.5 max-sm:border-[1.5px]" />
          <span className="max-sm:hidden">
            {status.percent === null ? "Rendering" : `${status.percent}%`}
          </span>
        </span>
      );
    case "ready":
      return (
        <span
          aria-hidden="true"
          data-testid="highlights-status"
          data-state="ready"
          className={`${corner} text-ink-tertiary max-sm:top-1 max-sm:right-1`}
        >
          <span
            data-testid="highlights-ready"
            className="inline-flex items-center gap-1"
          >
            <span className="size-1.5 rounded-full bg-status-done" />
            <span className="max-sm:hidden">
              {formatTime(status.durationS)}
            </span>
          </span>
        </span>
      );
    case "failed":
      return (
        <span
          aria-hidden="true"
          data-testid="highlights-status"
          data-state="failed"
          className={`${corner} text-status-failed max-sm:top-1 max-sm:right-1`}
        >
          <span className="size-1.5 rounded-full bg-status-failed" />
          <span className="max-sm:hidden">Failed</span>
        </span>
      );
  }
}
