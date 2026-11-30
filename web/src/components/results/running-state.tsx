"use client";

// The results page while its analysis is queued or running (#264, replacing the progress
// page): the VOD's thumbnail with a progress pill ("56% · ~4 min left" or "Queued · 2nd in
// line"), the current step as one quiet line, and ten empty clip tiles that fill in when the
// analysis is done. A failed analysis shows a quiet error, where it stopped, and "Try again"
// first only when trying again can help.

import type { ReactNode } from "react";

import { Button, ButtonLink } from "@/components/ui/button";
import {
  AlertCircleIcon,
  FilmIcon,
  WarningIcon,
} from "@/components/ui/icons";
import { ProgressPill } from "@/components/ui/progress-pill";
import type { Job, JobSummary } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import { TOP_CLIPS } from "@/lib/top-clips";

import { ClipGridSkeleton } from "./clip-grid";

type Summary = Pick<
  JobSummary,
  "title" | "broadcaster_display_name" | "duration_s" | "thumbnail_url"
> | null;

/** The analysis's place in line or progress, as drawn on the thumbnail. */
export function JobPill({ job }: { job: Job }) {
  if (job.state === "queued") {
    return <ProgressPill state="queued" position={job.queue_position} inLine />;
  }
  if (job.state === "failed") return <ProgressPill state="failed" />;
  const progress = job.progress;
  const overall = progress?.overall_fraction;
  if (overall !== null && overall !== undefined) {
    return (
      <ProgressPill
        state="running"
        percent={overall * 100}
        etaS={progress?.eta_s ?? null}
      />
    );
  }
  // No estimate (an older server, or pipeline mode before one exists): show the step instead.
  return (
    <ProgressPill
      state="running"
      percent={null}
      label={
        progress && progress.stage_count > 0
          ? `Step ${progress.stage_index} of ${progress.stage_count}`
          : "Starting"
      }
    />
  );
}

/** "Downloading audio · step 4 of 6", or what a queued job waits for. */
export function stepLine(job: Job): string {
  if (job.state === "queued") {
    return job.queue_position && job.queue_position > 1
      ? "Waiting for the analyses ahead of it"
      : "Starts as soon as the server is free";
  }
  const progress = job.progress;
  if (!progress) return "Starting…";
  const step =
    progress.stage_count > 0
      ? ` · step ${progress.stage_index} of ${progress.stage_count}`
      : "";
  const measured =
    progress.stage_fraction !== null
      ? ` (${Math.round(progress.stage_fraction * 100)}%)`
      : "";
  return `${progress.message}${measured}${step}`;
}

/**
 * Failures that trying again can fix (api-contract.md § 3.5): Twitch or a tool failing for a
 * while, a server restart, a bug. Unknown codes count too. The others (`vod_unavailable`,
 * `vod_unsupported`, `video_mismatch`, `invalid_range`, `no_usable_signals`) fail the same way
 * again.
 */
const PERMANENT_FAILURES = new Set([
  "vod_unavailable",
  "vod_unsupported",
  "video_mismatch",
  "invalid_range",
  "no_usable_signals",
]);

export function retryMayHelp(job: Pick<Job, "error">): boolean {
  const code = job.error?.code;
  return !code || !PERMANENT_FAILURES.has(code);
}

/** "Stopped while downloading audio · step 4 of 6", from the failed job's last progress. */
export function stoppedLine(job: Pick<Job, "progress">): string | null {
  const progress = job.progress;
  if (!progress) return null;
  const message = progress.message.trim();
  const what = message
    ? `Stopped while ${message.charAt(0).toLowerCase()}${message.slice(1)}`
    : "Stopped";
  return progress.stage_count > 0
    ? `${what} · step ${progress.stage_index} of ${progress.stage_count}`
    : what;
}

function Thumbnail({ summary, pill }: { summary: Summary; pill: ReactNode }) {
  return (
    <div className="relative aspect-video w-40 shrink-0 overflow-hidden rounded-card bg-surface-media sm:w-56">
      {summary?.thumbnail_url ? (
        // Twitch thumbnails, or the mock's generated data: URLs.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={summary.thumbnail_url}
          alt=""
          className="size-full object-cover opacity-80"
        />
      ) : (
        <span className="flex size-full items-center justify-center bg-surface-panel text-ink-tertiary">
          <FilmIcon className="size-6" />
        </span>
      )}
      <span className="absolute inset-0 flex items-center justify-center p-2">
        {pill}
      </span>
    </div>
  );
}

function JobMeta({ summary, videoId }: { summary: Summary; videoId: string }) {
  const meta = [
    summary?.broadcaster_display_name,
    summary?.duration_s ? formatTime(summary.duration_s) : null,
  ].filter(Boolean);
  return (
    <>
      <h1 className="line-clamp-2 text-label font-semibold text-balance break-words text-ink-primary">
        {summary?.title ?? `VOD ${videoId}`}
      </h1>
      {meta.length > 0 && (
        <p className="text-sm text-ink-secondary tabular-nums">
          {meta.join(" · ")}
        </p>
      )}
    </>
  );
}

export function RunningState({ job, summary }: { job: Job; summary: Summary }) {
  const line = stepLine(job);
  return (
    <div className="flex flex-col gap-8">
      <header className="flex items-center gap-4 sm:gap-5">
        <Thumbnail summary={summary} pill={<JobPill job={job} />} />
        <div className="flex min-w-0 flex-col gap-1">
          <JobMeta summary={summary} videoId={job.video_id} />
          <p
            data-testid="job-step"
            className="text-sm text-ink-secondary"
            aria-live="polite"
          >
            {line}
          </p>
        </div>
      </header>
      <ClipGridSkeleton
        count={TOP_CLIPS}
        label={
          job.state === "queued"
            ? "Clips appear here once the analysis runs"
            : "Clips appear here when the analysis finishes"
        }
      />
    </div>
  );
}

/**
 * A quiet problem on the results page, with no card: an icon, a title, the message and what to
 * do. The failed analysis, an unknown job and a server that doesn't answer all use it.
 */
export function ResultsProblem({
  title,
  message,
  details,
  heading: Heading = "h2",
  tone = "danger",
  alert = false,
  actions,
}: {
  title: string;
  message: string;
  /** Quieter lines under the message (where the analysis stopped). */
  details?: ReactNode;
  heading?: "h1" | "h2";
  tone?: "danger" | "warning";
  alert?: boolean;
  actions?: ReactNode;
}) {
  return (
    <section
      role={alert ? "alert" : undefined}
      className="flex max-w-lg flex-col items-start gap-3"
    >
      <div className="flex items-start gap-2.5">
        {tone === "danger" ? (
          <AlertCircleIcon className="mt-0.5 size-5 shrink-0 text-status-failed" />
        ) : (
          <WarningIcon className="mt-0.5 size-5 shrink-0 text-status-warning" />
        )}
        <div className="flex min-w-0 flex-col gap-1">
          <Heading className="text-base font-semibold text-balance text-ink-primary">
            {title}
          </Heading>
          <p className="text-sm text-pretty break-words text-ink-secondary">
            {message}
          </p>
          {details}
        </div>
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2 pl-7">{actions}</div>
      )}
    </section>
  );
}

export function FailedState({
  job,
  summary,
  onRetry,
  retrying,
  retryError,
}: {
  job: Job;
  summary: Summary;
  onRetry: () => void;
  retrying: boolean;
  retryError: string | null;
}) {
  const retryFirst = retryMayHelp(job);
  const stopped = stoppedLine(job);
  const tryAgain = (
    <Button
      variant={retryFirst ? "primary" : "ghost"}
      disabled={retrying}
      onClick={onRetry}
    >
      {retrying ? "Starting…" : "Try again"}
    </Button>
  );
  const another = (
    <ButtonLink href="/" variant={retryFirst ? "ghost" : "primary"}>
      Analyze another VOD
    </ButtonLink>
  );
  return (
    <div className="flex flex-col gap-8">
      <header className="flex items-center gap-4 sm:gap-5">
        <Thumbnail summary={summary} pill={<JobPill job={job} />} />
        <div className="flex min-w-0 flex-col gap-1">
          <JobMeta summary={summary} videoId={job.video_id} />
        </div>
      </header>
      <ResultsProblem
        alert
        title="The analysis stopped"
        message={
          job.error?.message ?? "Something went wrong while analyzing this VOD."
        }
        details={
          <>
            {stopped && (
              <p
                data-testid="job-stopped"
                className="text-sm text-ink-tertiary tabular-nums"
              >
                {stopped}
              </p>
            )}
            {retryError && (
              <p className="text-sm text-status-failed">{retryError}</p>
            )}
          </>
        }
        actions={
          retryFirst ? (
            <>
              {tryAgain}
              {another}
            </>
          ) : (
            <>
              {another}
              {tryAgain}
            </>
          )
        }
      />
    </div>
  );
}
