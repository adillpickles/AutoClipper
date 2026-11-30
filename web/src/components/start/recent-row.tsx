"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { ChevronRightIcon } from "@/components/ui/icons";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import { ProgressPill } from "@/components/ui/progress-pill";
import { Skeleton } from "@/components/ui/skeleton";
import { getApiClient, POLL_INTERVAL_MS } from "@/lib/api/client";
import type { JobSummary, Progress } from "@/lib/api/types";
import { formatTime, localFileName } from "@/lib/format";
import { schedulePoll } from "@/lib/poll";

/** How many recent analyses the start page shows. */
export const RECENT_COUNT = 6;

/**
 * A job's progress over its whole run, 0–100: the server's estimate when it sends one (#259),
 * else the finished stages plus the current stage's share.
 */
export function overallPercent(progress: Progress | null): number | null {
  if (!progress) return null;
  if (typeof progress.overall_fraction === "number") {
    return Math.round(progress.overall_fraction * 100);
  }
  if (!(progress.stage_count > 0)) return null;
  const done =
    Math.max(0, progress.stage_index - 1) + (progress.stage_fraction ?? 0);
  return Math.round((done / progress.stage_count) * 100);
}

function tileTitle(job: JobSummary): string {
  if (job.title?.trim()) return job.title;
  return localFileName(job.video_path) ?? `VOD ${job.video_id}`;
}

function tileHref(job: JobSummary): string {
  return job.state === "done" && job.result_available
    ? `/jobs/${job.job_id}/results`
    : `/jobs/${job.job_id}`;
}

function statusOverlay(job: JobSummary) {
  switch (job.state) {
    case "running":
      return (
        <ProgressPill
          state="running"
          percent={overallPercent(job.progress)}
          etaS={job.progress?.eta_s ?? null}
        />
      );
    case "queued":
      return (
        <ProgressPill state="queued" position={job.queue_position ?? null} />
      );
    case "failed":
      return <ProgressPill state="failed" />;
    default:
      return null;
  }
}

function isActive(job: JobSummary): boolean {
  return job.state === "queued" || job.state === "running";
}

/**
 * "Recent" under the composer: the newest analyses as tiles, with their progress on the
 * thumbnail while they run, as wide as the page's column; a row that doesn't fit scrolls
 * sideways with a fade on the side with more. Hidden when there are none or the library can't
 * be read.
 */
export function RecentRow() {
  const [jobs, setJobs] = useState<JobSummary[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLUListElement>();

  useEffect(() => {
    let cancelled = false;
    getApiClient()
      .listJobs({ limit: RECENT_COUNT })
      .then((response) => {
        if (!cancelled) setJobs(response.items.slice(0, RECENT_COUNT));
      })
      .catch(() => {
        if (!cancelled) setJobs((current) => current ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  const active = jobs?.some(isActive) ?? false;
  useEffect(() => {
    if (!active) return;
    return schedulePoll(() => setRefresh((n) => n + 1), POLL_INTERVAL_MS);
  }, [active, jobs]);

  if (jobs === null) {
    return (
      <section
        aria-hidden="true"
        className="flex w-full min-w-0 flex-col gap-3"
      >
        <Skeleton className="h-5 w-16" />
        <div className="grid grid-cols-[repeat(6,minmax(11rem,1fr))] gap-4 overflow-hidden">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="aspect-video rounded-card" />
          ))}
        </div>
      </section>
    );
  }
  if (jobs.length === 0) return null;

  return (
    <section
      aria-labelledby="recent-heading"
      className="flex w-full min-w-0 flex-col gap-3"
    >
      <div className="flex items-baseline gap-3">
        <h2
          id="recent-heading"
          className="text-base font-semibold text-ink-primary"
        >
          Recent
        </h2>
        <Link
          href="/library"
          className={`inline-flex items-center gap-0.5 rounded-pill text-sm text-ink-secondary transition-colors hover:text-ink-primary ${FOCUS_RING}`}
        >
          View all
          <ChevronRightIcon className="size-3.5" />
        </Link>
      </div>
      <ul
        ref={fadeTarget}
        aria-label="Recent analyses"
        style={fadeStyle}
        className="-m-1 grid [scrollbar-width:thin] grid-cols-[repeat(6,minmax(11rem,1fr))] gap-4 overflow-x-auto p-1 pb-2"
      >
        {jobs.map((job) => {
          const channel = job.broadcaster_display_name;
          return (
            <li key={job.job_id} className="min-w-0">
              <MediaTile
                href={tileHref(job)}
                src={job.thumbnail_url}
                title={tileTitle(job)}
                meta={channel ?? `VOD ${job.video_id}`}
                tint={job.state === "failed" ? "failed" : undefined}
                overlays={{
                  center: statusOverlay(job),
                  topRight:
                    job.state === "done" ? (
                      <ProgressPill state="done" />
                    ) : undefined,
                  bottomRight:
                    job.duration_s !== null && job.state === "done" ? (
                      <MediaChip>{formatTime(job.duration_s)}</MediaChip>
                    ) : undefined,
                }}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
