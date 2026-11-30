"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { Avatar } from "@/components/ui/avatar";
import { FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  FileVideoIcon,
  InfoIcon,
  MoreIcon,
  RefreshIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import {
  formatEta,
  ordinal,
  ProgressPill,
} from "@/components/ui/progress-pill";
import { STATUS_TEXT, StatusDot, type Status } from "@/components/ui/status";
import type { JobSummary } from "@/lib/api/types";
import { formatBroadcastDate, formatTime } from "@/lib/format";
import {
  channelName,
  jobDisplayTitle,
  jobHref,
  jobPercent,
  NO_CHANNEL,
  spokenStatus,
  vodsLabel,
  type ChannelGroup,
} from "@/lib/library";

export interface JobActions {
  onDetails: (job: JobSummary) => void;
  onReanalyze: (job: JobSummary) => void;
  onDelete: (job: JobSummary) => void;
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

/** For end-to-end tests: a tile or row by its VOD ("library-job-2941757172"). */
function jobTestId(job: JobSummary): string {
  return `library-job-${job.video_id}`;
}

function isInterrupted(job: JobSummary): boolean {
  return job.state === "failed" && job.error?.code === "interrupted";
}

/** The line under a tile's title: the channel, or the VOD ID when the title isn't it already. */
function jobMeta(job: JobSummary): string | null {
  if (job.broadcaster_display_name || job.broadcaster_login) {
    return channelName(job);
  }
  return job.title || job.video_path ? `VOD ${job.video_id}` : null;
}

/** The ⋯ menu of a tile or row: Details, Re-analyze, Delete. Shown on hover and focus. */
function JobMenu({
  job,
  title,
  actions,
}: {
  job: JobSummary;
  title: string;
  actions: JobActions;
}) {
  const working = job.state === "queued" || job.state === "running";
  return (
    <Menu
      label={`Actions for ${title}`}
      trigger={(props) => (
        <IconButton
          {...props}
          label={`More actions for ${title}`}
          tooltip={false}
          size="sm"
          className="opacity-0 group-focus-within/item:opacity-100 group-hover/item:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100"
        >
          <MoreIcon />
        </IconButton>
      )}
    >
      <MenuItem icon={<InfoIcon />} onSelect={() => actions.onDetails(job)}>
        Details
      </MenuItem>
      <MenuItem
        icon={<RefreshIcon />}
        disabled={working}
        onSelect={() => actions.onReanalyze(job)}
      >
        Re-analyze
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={<TrashIcon />}
        tone="danger"
        disabled={working}
        onSelect={() => actions.onDelete(job)}
      >
        Delete
      </MenuItem>
    </Menu>
  );
}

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
 * The cover of a failed job that has no thumbnail: the failed tint on an empty frame. A tile's
 * "Failed" pill sits in the middle; a row's small thumbnail has a file icon there instead.
 */
function FailedCover({ small = false }: { small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-testid="failed-cover"
      className="flex size-full items-center justify-center bg-status-failed-soft text-status-failed/70"
    >
      {small && <FileVideoIcon className="size-4" />}
    </span>
  );
}

/** A gallery tile: thumbnail with the job's status on it, title, channel; opens the results. */
export function JobTile({
  job,
  actions,
  highlighted,
}: {
  job: JobSummary;
  actions: JobActions;
  highlighted: boolean;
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

  return (
    <li data-testid={jobTestId(job)} className="group/item min-w-0">
      <SpokenStatus job={job} />
      <MediaTile
        id={jobElementId(job.job_id)}
        src={job.thumbnail_url}
        title={title}
        meta={jobMeta(job)}
        href={jobHref(job)}
        describedBy={jobStatusId(job.job_id)}
        highlighted={highlighted}
        // A failed job without a thumbnail still gets the red tint, not a plain gray cover.
        cover={
          job.state === "failed" && !job.thumbnail_url ? (
            <FailedCover />
          ) : undefined
        }
        tint={job.state === "failed" ? "failed" : undefined}
        appear
        overlays={{
          // The link's description says the status; the pills only draw it.
          center: center && <span aria-hidden="true">{center}</span>,
          topRight:
            job.state === "done" ? (
              <span aria-hidden="true" className="flex">
                <ProgressPill state="done" size="sm" />
              </span>
            ) : undefined,
          bottomRight:
            job.duration_s !== null ? (
              <MediaChip>{formatTime(job.duration_s)}</MediaChip>
            ) : undefined,
        }}
        actions={<JobMenu job={job} title={title} actions={actions} />}
      />
    </li>
  );
}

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

/** A compact row for the All view: small thumbnail, title, channel, length, date, status, clips. */
export function JobRow({
  job,
  actions,
  highlighted,
}: {
  job: JobSummary;
  actions: JobActions;
  highlighted: boolean;
}) {
  const title = jobDisplayTitle(job);
  const meta = [
    jobMeta(job),
    job.duration_s !== null ? formatTime(job.duration_s) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const { status, label } = rowStatus(job);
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
  return (
    <li
      id={jobElementId(job.job_id)}
      data-testid={jobTestId(job)}
      className={`group/item relative flex min-w-0 items-center gap-3 rounded-card px-2 py-2 outline-2 -outline-offset-2 transition-[background-color,outline-color] duration-200 hover:bg-surface-panel motion-safe:animate-rise-in sm:gap-4 ${
        highlighted ? "outline-accent" : "outline-transparent"
      } has-[[data-row-open]:focus-visible]:outline-focus-ring`}
    >
      <span className="relative aspect-video w-20 shrink-0 overflow-hidden rounded-control bg-surface-media sm:w-24">
        {job.thumbnail_url ? (
          // Thumbnails are remote Twitch images or generated mock images.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={job.thumbnail_url}
            alt=""
            loading="lazy"
            className="size-full object-cover"
          />
        ) : job.state === "failed" ? (
          <FailedCover small />
        ) : (
          <span
            aria-hidden="true"
            className="block size-full bg-surface-control"
          />
        )}
        {job.state === "failed" && job.thumbnail_url && (
          <span
            aria-hidden="true"
            className="absolute inset-0 bg-status-failed/20"
          />
        )}
      </span>
      <SpokenStatus job={job} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Link
          href={jobHref(job)}
          data-row-open=""
          aria-describedby={jobStatusId(job.job_id)}
          className="truncate text-sm font-medium text-ink-primary outline-none before:absolute before:inset-0 before:z-[1] before:content-['']"
        >
          {title}
        </Link>
        {meta && (
          <p className="truncate text-sm text-ink-tertiary tabular-nums">
            {meta}
          </p>
        )}
        {/* Phones: the status goes under the title instead of in its own column. */}
        <p
          aria-hidden="true"
          className={`flex min-w-0 sm:hidden ${statusClass}`}
        >
          {statusContent}
        </p>
      </div>
      {/* The date only from 1024px, so titles keep their room on tablets. */}
      <span className="hidden w-28 shrink-0 text-sm text-ink-tertiary tabular-nums lg:block">
        {formatBroadcastDate(job.created_at)}
      </span>
      <span
        aria-hidden="true"
        className={`hidden shrink-0 sm:flex sm:w-28 lg:w-36 ${statusClass}`}
      >
        {statusContent}
      </span>
      <span className="hidden w-16 shrink-0 text-right text-2xs text-ink-tertiary tabular-nums sm:block">
        {job.state === "done"
          ? `${job.export_count} ${job.export_count === 1 ? "clip" : "clips"}`
          : "–"}
      </span>
      <div className="relative z-[2] shrink-0">
        <JobMenu job={job} title={title} actions={actions} />
      </div>
    </li>
  );
}

/** A By channel card: avatar, name and how many VODs; picking it filters the gallery. */
export function ChannelCard({
  channel,
  onSelect,
}: {
  channel: ChannelGroup;
  onSelect: (channel: ChannelGroup) => void;
}) {
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={() => onSelect(channel)}
        className={`flex w-full min-w-0 items-center gap-3 rounded-card bg-surface-panel p-3 text-left transition-colors duration-150 hover:bg-surface-control motion-safe:animate-rise-in ${FOCUS_RING}`}
      >
        {channel.key === NO_CHANNEL ? (
          <UnknownChannelAvatar size="lg" />
        ) : (
          <Avatar
            src={channel.avatarUrl}
            name={channel.name}
            size="lg"
            decorative
          />
        )}
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-label font-medium text-ink-primary">
            {channel.name}
          </span>
          <span className="text-sm text-ink-tertiary tabular-nums">
            {vodsLabel(channel.count)}
          </span>
        </span>
      </button>
    </li>
  );
}
