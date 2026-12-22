"use client";

import Link from "next/link";
import { memo, type ReactNode } from "react";

import { JobCover } from "@/components/library/job-cover";
import { Avatar } from "@/components/ui/avatar";
import { FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  CheckIcon,
  FileVideoIcon,
  FilmIcon,
  InfoIcon,
  MoreIcon,
  RefreshIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import { Menu, MenuItem } from "@/components/ui/menu";
import {
  formatEta,
  ordinal,
  ProgressPill,
} from "@/components/ui/progress-pill";
import { STATUS_TEXT, StatusDot, type Status } from "@/components/ui/status";
import type { JobSummary } from "@/lib/api/types";
import { formatLocalDate, formatTime } from "@/lib/format";
import {
  channelKey,
  channelName,
  channelPageHref,
  failureReason,
  isDeletable,
  jobDisplayTitle,
  jobHref,
  jobPercent,
  NO_CHANNEL,
  spokenStatus,
} from "@/lib/library";

export interface JobActions {
  onDetails: (job: JobSummary) => void;
  onReanalyze: (job: JobSummary) => void;
  onDelete: (job: JobSummary) => void;
}

/** Select mode's checkbox for one job: on for jobs that can be deleted, dimmed for the rest. */
export interface JobSelection {
  checked: boolean;
  onChange: (job: JobSummary, checked: boolean) => void;
}

/** The DOM id of a job's tile or row, for `?highlight=` scrolling. */
export function jobElementId(jobId: string): string {
  return `library-job-${jobId}`;
}

/** The id of the hidden text that tells screen readers a job's status. */
function jobStatusId(jobId: string): string {
  return `${jobElementId(jobId)}-status`;
}

/**
 * A job's status in words ("Running, 56%, about 4 minutes left"), hidden: it describes the
 * tile's or row's link, since the status on the cover or in the row is only drawn.
 */
function SpokenStatus({ job }: { job: JobSummary }) {
  return (
    <span id={jobStatusId(job.job_id)} hidden>
      {spokenStatus(job)}
    </span>
  );
}

/** For end-to-end tests: a tile or row by its VOD ("library-job-9000000001"). */
function jobTestId(job: JobSummary): string {
  return `library-job-${job.video_id}`;
}

function isInterrupted(job: JobSummary): boolean {
  return job.state === "failed" && job.error?.code === "interrupted";
}

function isWorking(job: JobSummary): boolean {
  return job.state === "queued" || job.state === "running";
}

/** Shown on hover and keyboard focus with a mouse; always on touch screens. */
const ON_HOVER =
  "opacity-0 group-focus-within/item:opacity-100 group-hover/item:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100";

/** The avatar of jobs without a known channel: a neutral file icon instead of initials. */
export function UnknownChannelAvatar({ size }: { size: "xs" | "lg" }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-full bg-surface-elevated text-ink-tertiary ${
        size === "xs" ? "size-5" : "size-10"
      }`}
    >
      <FileVideoIcon className={size === "xs" ? "size-3" : "size-5"} />
    </span>
  );
}

/**
 * The channel a job came from, as a link to that channel's page (its VODs, tracking); plain text
 * when its login isn't known, and in select mode, where the tile is one checkbox. Sits above
 * the tile's or row's own link.
 */
function ChannelLink({
  job,
  linked = true,
}: {
  job: JobSummary;
  linked?: boolean;
}) {
  if (channelKey(job) === NO_CHANNEL) return null;
  const name = channelName(job);
  const href = linked ? channelPageHref(job) : null;
  const content = (
    <>
      <Avatar
        src={job.profile_image_url ?? null}
        name={name}
        size="xs"
        decorative
      />
      <span className="truncate">{name}</span>
    </>
  );
  const className =
    "relative z-[2] inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-control text-sm text-ink-secondary";
  return href ? (
    <Link
      href={href}
      className={`${className} underline-offset-2 transition-colors duration-150 hover:text-ink-primary hover:underline ${FOCUS_RING}`}
    >
      {content}
    </Link>
  ) : (
    <span className={className}>{content}</span>
  );
}

/** A failed job's reason, in red, cut to one line (the whole text on hover). */
function FailureLine({ job }: { job: JobSummary }) {
  const reason = failureReason(job);
  if (!reason) return null;
  return (
    <span
      title={reason}
      className="block min-w-0 truncate text-sm text-status-failed"
    >
      {reason}
    </span>
  );
}

/**
 * A job's controls: Re-analyze on a failed job (always shown: it's what to do next), Delete (on
 * hover and focus) and a ⋯ menu with Details and Re-analyze. On a tile they sit in the cover's
 * corner (`media`), in a row at its end.
 */
function JobControls({
  job,
  title,
  actions,
  media = false,
}: {
  job: JobSummary;
  title: string;
  actions: JobActions;
  media?: boolean;
}) {
  const failed = job.state === "failed";
  const working = isWorking(job);
  return (
    <>
      {failed && (
        <IconButton
          label={`Re-analyze ${title}`}
          size="sm"
          variant={media ? "media" : "control"}
          onClick={() => actions.onReanalyze(job)}
        >
          <RefreshIcon />
        </IconButton>
      )}
      {!working && (
        <IconButton
          label={`Delete ${title}`}
          size="sm"
          variant={media ? "media" : "ghost"}
          onClick={() => actions.onDelete(job)}
          className={`${ON_HOVER} hover:text-status-failed`}
        >
          <TrashIcon />
        </IconButton>
      )}
      <Menu
        label={`Actions for ${title}`}
        trigger={(props) => (
          <IconButton
            {...props}
            label={`More actions for ${title}`}
            tooltip={false}
            size="sm"
            variant={media ? "media" : "ghost"}
            className={ON_HOVER}
          >
            <MoreIcon />
          </IconButton>
        )}
      >
        <MenuItem icon={<InfoIcon />} onSelect={() => actions.onDetails(job)}>
          Details
        </MenuItem>
        {!failed && (
          <MenuItem
            icon={<RefreshIcon />}
            disabled={working}
            onSelect={() => actions.onReanalyze(job)}
          >
            Re-analyze
          </MenuItem>
        )}
      </Menu>
    </>
  );
}

/**
 * Select mode's click layer over a tile or row: the whole item is the checkbox's label, and the
 * checkbox is its only tab stop. A job that can't be deleted yet (it's running) has none.
 */
function SelectLayer({
  job,
  title,
  selection,
}: {
  job: JobSummary;
  title: string;
  selection: JobSelection;
}) {
  if (!isDeletable(job)) return null;
  return (
    <label
      data-testid="library-select-layer"
      className="absolute inset-0 z-[3] cursor-pointer rounded-card"
    >
      <span className="absolute top-2 left-2 inline-flex size-6 items-center justify-center rounded-control bg-black/60 backdrop-blur-sm has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-focus-ring-media">
        <input
          type="checkbox"
          aria-label={`Select ${title}`}
          checked={selection.checked}
          onChange={(event) => selection.onChange(job, event.target.checked)}
          className="size-4 cursor-pointer accent-[var(--accent)] focus-visible:outline-none"
        />
      </span>
    </label>
  );
}

/**
 * How many of a job's moments have a finished clip: each moment once, however many times it was
 * exported again in the editor, so it matches the results page's "10 ready". The total of
 * exports (`export_count`) when the summary doesn't list them (an older server).
 */
export function clipCount(job: JobSummary): number {
  if (job.exports.length === 0) return job.export_count;
  return new Set(
    job.exports
      .filter((render) => render.state === "done" && render.file_available)
      .map((render) => render.candidate_id ?? render.render_id),
  ).size;
}

/**
 * When the job was analyzed (a finished analysis: when it finished), else when it was submitted
 * (queued, running, or failed before it could finish), in local time.
 */
export function jobDate(job: JobSummary): { label: string; date: string } {
  return job.state === "done"
    ? {
        label: "Analyzed",
        date: formatLocalDate(job.finished_at ?? job.created_at),
      }
    : { label: "Submitted", date: formatLocalDate(job.created_at) };
}

/** The cover's corner label of a finished job: how many clips it rendered, else its moments. */
function outputChip(job: JobSummary): ReactNode {
  if (job.state !== "done") return undefined;
  if (!job.result_available) {
    return (
      <MediaChip className="text-status-warning">Result missing</MediaChip>
    );
  }
  const clips = clipCount(job);
  const label =
    clips > 0
      ? `${clips} ${clips === 1 ? "clip" : "clips"}`
      : job.candidate_count
        ? `${job.candidate_count} ${job.candidate_count === 1 ? "moment" : "moments"}`
        : null;
  return label ? (
    <MediaChip className="gap-1">
      <FilmIcon className="size-3" />
      {label}
    </MediaChip>
  ) : undefined;
}

/**
 * A finished analysis's mark on its cover: a green ✓ "Done", so it reads at a glance (a dot alone
 * didn't). Drawn only: the tile's link description already says the status.
 */
function DoneMark() {
  return (
    <span
      aria-hidden="true"
      data-testid="job-done-mark"
      className="inline-flex h-6 items-center gap-1 rounded-pill bg-status-done pr-2 pl-1.5 text-2xs font-semibold text-primary-ink"
    >
      <CheckIcon className="size-3.5" strokeWidth={2.75} />
      Done
    </span>
  );
}

/**
 * A gallery tile: a big cover with the job's status drawn on it, the title, and the channel
 * (a link to its page) with the date, or a failed job's reason. The whole tile opens the job's
 * page: its results, or its progress while it runs. In select mode the whole tile toggles its
 * checkbox instead.
 *
 * Memoized, like `JobRow`: a progress poll redraws only the jobs it changed, not a whole library.
 */
export const JobTile = memo(function JobTile({
  job,
  actions,
  highlighted,
  showChannel = true,
  selection,
  className = "",
}: {
  job: JobSummary;
  actions: JobActions;
  highlighted: boolean;
  /** Off where the channel is already named (a channel's section, a channel filter). */
  showChannel?: boolean;
  /** Set in select mode. */
  selection?: JobSelection;
  className?: string;
}) {
  const title = jobDisplayTitle(job);
  let center: ReactNode;
  if (job.state === "running") {
    center = (
      <ProgressPill
        state="running"
        percent={jobPercent(job.progress)}
        etaS={job.progress?.eta_s}
      />
    );
  } else if (job.state === "queued") {
    // "Queued · 2nd": the results page spells out "in line", a tile stays short.
    center = <ProgressPill state="queued" position={job.queue_position} />;
  } else if (job.state === "failed") {
    center = (
      <ProgressPill
        state="failed"
        label={isInterrupted(job) ? "Interrupted" : "Failed"}
      />
    );
  }

  const selecting = selection !== undefined;
  const channel = showChannel && channelKey(job) !== NO_CHANNEL;
  const meta =
    job.state === "failed" ? (
      <FailureLine job={job} />
    ) : (
      <span
        className={`flex min-w-0 items-center gap-3 ${
          channel ? "justify-between" : ""
        }`}
      >
        {channel && <ChannelLink job={job} linked={!selecting} />}
        {/* When it was analyzed, in local time (the results page shows the stream's date). */}
        <span className="shrink-0 text-2xs text-ink-tertiary tabular-nums">
          {jobDate(job).label} {jobDate(job).date}
        </span>
      </span>
    );

  return (
    <li
      data-testid={jobTestId(job)}
      className={`group/item relative min-w-0 ${className}`}
    >
      <SpokenStatus job={job} />
      <MediaTile
        id={jobElementId(job.job_id)}
        cover={
          <JobCover job={job} zoom={!selecting} emblem={center === undefined} />
        }
        title={title}
        meta={meta}
        href={selecting ? undefined : jobHref(job)}
        describedBy={jobStatusId(job.job_id)}
        highlighted={highlighted || (selection?.checked ?? false)}
        dimmed={selecting && !isDeletable(job)}
        appear
        overlays={{
          // The link's description says the status; the pills only draw it.
          center: center && <span aria-hidden="true">{center}</span>,
          topLeft:
            job.state === "done" && job.result_available ? (
              <DoneMark />
            ) : undefined,
          bottomLeft: outputChip(job),
          bottomRight:
            job.duration_s !== null ? (
              <MediaChip>{formatTime(job.duration_s)}</MediaChip>
            ) : undefined,
        }}
      />
      {/* The controls sit on the cover's corner but come after the title in the tab order:
          the tile's own link first, then what else can be done with it. */}
      {!selecting && (
        <div className="absolute top-2 right-2 z-[2] flex items-center gap-1">
          <JobControls job={job} title={title} actions={actions} media />
        </div>
      )}
      {selection && (
        <SelectLayer job={job} title={title} selection={selection} />
      )}
    </li>
  );
});

/** A row's status: a dot and a short label ("56% · ~4 min left", "Queued · 2nd"). */
function rowStatus(job: JobSummary): { status: Status; label: string } {
  switch (job.state) {
    case "running": {
      const percent = jobPercent(job.progress);
      const eta =
        job.progress?.eta_s != null ? formatEta(job.progress.eta_s) : "";
      return {
        status: "running",
        label:
          [percent === null ? "Starting" : `${percent}%`, eta]
            .filter(Boolean)
            .join(" · ") || "Running",
      };
    }
    case "queued":
      return {
        status: "queued",
        label: job.queue_position
          ? `Queued · ${ordinal(job.queue_position)}`
          : "Queued",
      };
    case "failed":
      return {
        status: "failed",
        label: isInterrupted(job) ? "Interrupted" : "Failed",
      };
    default:
      return { status: "done", label: "Done" };
  }
}

/** What a finished job made ("10 clips", else "8 moments"), for the All view's last column. */
function outputLabel(job: JobSummary): string | null {
  if (job.state !== "done") return null;
  const clips = clipCount(job);
  if (clips > 0) return `${clips} ${clips === 1 ? "clip" : "clips"}`;
  const moments = job.candidate_count ?? 0;
  return `${moments} ${moments === 1 ? "moment" : "moments"}`;
}

/**
 * A row of the All view, across the page's width: thumbnail, title with the channel (or a failed
 * job's reason), then date, length, status and clips in columns that come in as the screen
 * widens. The whole row opens the job's page; in select mode it toggles its checkbox.
 */
export const JobRow = memo(function JobRow({
  job,
  actions,
  highlighted,
  showChannel = true,
  selection,
}: {
  job: JobSummary;
  actions: JobActions;
  highlighted: boolean;
  showChannel?: boolean;
  selection?: JobSelection;
}) {
  const title = jobDisplayTitle(job);
  const { status, label } = rowStatus(job);
  const selecting = selection !== undefined;
  const statusClass = `items-center gap-1.5 text-2xs font-medium tabular-nums ${
    status === "done" ? "text-ink-secondary" : STATUS_TEXT[status]
  }`;
  // Drawn only: the link's description says the status.
  const statusContent = (
    <>
      <StatusDot status={status} />
      <span className="truncate">{label}</span>
    </>
  );
  const outlined = highlighted || (selection?.checked ?? false);
  const clips = outputLabel(job);
  const date = jobDate(job);
  return (
    <li
      id={jobElementId(job.job_id)}
      data-testid={jobTestId(job)}
      className={`group/item relative flex min-w-0 items-center gap-3 rounded-card px-2 py-2 outline-2 -outline-offset-2 transition-[background-color,outline-color,opacity] duration-200 hover:bg-surface-panel motion-safe:animate-rise-in sm:gap-5 ${
        outlined ? "outline-accent" : "outline-transparent"
      } ${selecting && !isDeletable(job) ? "opacity-60" : ""} has-[[data-row-open]:focus-visible]:outline-focus-ring`}
    >
      <span className="relative aspect-video w-28 shrink-0 overflow-hidden rounded-control bg-surface-media sm:w-36 lg:w-44">
        <JobCover job={job} size="small" />
      </span>
      <SpokenStatus job={job} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {selecting ? (
          <p className="truncate text-label font-medium text-ink-primary">
            {title}
          </p>
        ) : (
          <Link
            href={jobHref(job)}
            data-row-open=""
            aria-describedby={jobStatusId(job.job_id)}
            className="truncate text-label font-medium text-ink-primary outline-none before:absolute before:inset-0 before:z-[1] before:content-['']"
          >
            {title}
          </Link>
        )}
        {job.state === "failed" ? (
          <FailureLine job={job} />
        ) : (
          showChannel && <ChannelLink job={job} linked={!selecting} />
        )}
        {/* Phones: the status and length go under the title instead of in columns. */}
        <p
          aria-hidden="true"
          className={`flex min-w-0 sm:hidden ${statusClass}`}
        >
          <StatusDot status={status} />
          <span className="truncate">
            {label}
            {job.duration_s !== null && (
              <span className="text-ink-tertiary">
                {" "}
                · {formatTime(job.duration_s)}
              </span>
            )}
          </span>
        </p>
      </div>
      {/* The date only from 1024px, so titles keep their room on tablets. */}
      <span
        title={date.label}
        className="hidden w-24 shrink-0 text-sm text-ink-tertiary tabular-nums lg:block"
      >
        <span className="sr-only">{date.label} </span>
        {date.date}
      </span>
      <span className="hidden w-16 shrink-0 text-sm text-ink-tertiary tabular-nums sm:block">
        {job.duration_s !== null ? formatTime(job.duration_s) : ""}
      </span>
      <span
        aria-hidden="true"
        className={`hidden shrink-0 sm:flex sm:w-28 lg:w-36 ${statusClass}`}
      >
        {statusContent}
      </span>
      <span className="hidden w-20 shrink-0 text-right text-sm text-ink-tertiary tabular-nums md:block">
        {clips}
      </span>
      {/* A fixed width, so the columns line up whichever controls a row has. */}
      <div className="relative z-[2] flex shrink-0 items-center justify-end gap-0.5 sm:w-[5.5rem]">
        {!selecting && (
          <JobControls job={job} title={title} actions={actions} />
        )}
      </div>
      {selection && (
        <SelectLayer job={job} title={title} selection={selection} />
      )}
    </li>
  );
});
