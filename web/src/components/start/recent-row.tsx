"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Avatar } from "@/components/ui/avatar";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { ChevronRightIcon, TrashIcon } from "@/components/ui/icons";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import { ProgressPill } from "@/components/ui/progress-pill";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import {
  getApiClient,
  POLL_INTERVAL_MS,
  requestErrorMessage,
} from "@/lib/api/client";
import type { JobSummary, Progress } from "@/lib/api/types";
import { formatTime, localFileName } from "@/lib/format";
import { schedulePoll } from "@/lib/poll";

import { outputTone, toneStyle } from "./output-tone";
import {
  clearFinishedAnalyses,
  finishedAnalyses,
  isRemovable,
  removeAnalysis,
} from "./remove-analyses";

/** How many recent analyses the start page shows: two rows of four on a wide screen. */
export const RECENT_COUNT = 8;

/** How long a removed tile offers Undo before the analysis is deleted. */
export const UNDO_MS = 5000;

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

/** The job's page: its results, which show the progress while it runs (#264). */
export function jobHref(job: JobSummary): string {
  return `/jobs/${encodeURIComponent(job.job_id)}/results`;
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
 * The cover of a job without a thumbnail (an older link job, a local file): the channel's
 * avatar on a wash of the color of what the job makes.
 */
function FallbackCover({ job }: { job: JobSummary }) {
  const tone = outputTone(
    job.options?.outputs ?? { clips: true, highlights: false },
  );
  const name = job.broadcaster_display_name;
  return (
    <span
      aria-hidden="true"
      style={toneStyle(tone)}
      className="flex size-full items-center justify-center bg-[radial-gradient(circle_at_50%_40%,color-mix(in_oklab,var(--tone)_26%,var(--surface-control)),var(--surface-panel)_75%)]"
    >
      {name ? (
        <Avatar
          src={job.profile_image_url ?? null}
          name={name}
          size="xl"
          decorative
        />
      ) : (
        <span className="text-label font-medium text-ink-secondary">
          {localFileName(job.video_path) ? "Your file" : "Twitch VOD"}
        </span>
      )}
    </span>
  );
}

/** The slot of a tile just removed, until its Undo runs out. */
function RemovedSlot({ title, onUndo }: { title: string; onUndo: () => void }) {
  // The remove button is gone: keep keyboard focus here, on Undo.
  const undoRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    undoRef.current?.focus();
  }, []);
  return (
    <div className="flex aspect-video flex-col items-center justify-center gap-2 rounded-card border border-dashed border-border-strong px-4 text-center motion-safe:animate-pop-in">
      <p className="line-clamp-2 text-sm text-ink-secondary">
        Removed <span className="text-ink-primary">{title}</span>
      </p>
      <Button
        ref={undoRef}
        variant="secondary"
        size="sm"
        onClick={onUndo}
        aria-label={`Undo removing ${title}`}
      >
        Undo
      </Button>
    </div>
  );
}

type ClearPhase =
  | { kind: "counting" }
  | { kind: "ready"; removable: number; active: number }
  | { kind: "clearing"; removed: number; total: number }
  | { kind: "failed"; message: string };

/** "Clear all": a confirm that counts what it removes, then removes it with its progress. */
function ClearAllDialog({
  onClose,
  onCleared,
}: {
  onClose: () => void;
  onCleared: (outcome: { removed: number; failed: number }) => void;
}) {
  const [phase, setPhase] = useState<ClearPhase>({ kind: "counting" });

  useEffect(() => {
    let cancelled = false;
    finishedAnalyses(getApiClient())
      .then((counts) => {
        if (!cancelled) setPhase({ kind: "ready", ...counts });
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setPhase({ kind: "failed", message: requestErrorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function clear(total: number) {
    setPhase({ kind: "clearing", removed: 0, total });
    try {
      const outcome = await clearFinishedAnalyses(getApiClient(), (removed) =>
        setPhase({ kind: "clearing", removed, total }),
      );
      onCleared(outcome);
    } catch (error) {
      setPhase({ kind: "failed", message: requestErrorMessage(error) });
    }
  }

  const clearing = phase.kind === "clearing";
  let description: string;
  if (phase.kind === "counting") description = "Counting your analyses…";
  else if (phase.kind === "failed") description = phase.message;
  else if (phase.kind === "clearing")
    description = `Removing ${Math.min(phase.removed + 1, phase.total)} of ${phase.total}…`;
  else if (phase.removable === 0)
    description =
      "Nothing to clear: analyses that are still running can't be removed.";
  else
    description = `${phase.removable} finished ${
      phase.removable === 1 ? "analysis leaves" : "analyses leave"
    } Recent and the Library, results included.${
      phase.active > 0
        ? ` ${phase.active} still running ${phase.active === 1 ? "stays" : "stay"}.`
        : ""
    } Videos already rendered stay on disk.`;

  return (
    <Dialog
      labelledBy="clear-recent-title"
      describedBy="clear-recent-description"
      onClose={() => {
        if (!clearing) onClose();
      }}
    >
      <DialogHeader
        titleId="clear-recent-title"
        title="Clear all analyses?"
        descriptionId="clear-recent-description"
        description={
          <span
            role={phase.kind === "failed" ? "alert" : undefined}
            className={phase.kind === "failed" ? "text-status-failed" : ""}
          >
            {description}
          </span>
        }
        onClose={() => {
          if (!clearing) onClose();
        }}
      />
      <div className="flex flex-wrap items-center justify-end gap-2 px-5 pb-5 sm:px-6">
        <Button variant="ghost" disabled={clearing} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={phase.kind !== "ready" || phase.removable === 0}
          aria-busy={clearing || undefined}
          onClick={() => {
            if (phase.kind === "ready") void clear(phase.removable);
          }}
        >
          {clearing ? "Clearing…" : "Clear all"}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * "Recent" under the composer, as wide as the page: the newest analyses as big thumbnails (a
 * sideways row on a phone, a grid from 640px), each opening its job's page, with the progress
 * on the cover while it runs. A finished one can be removed (with a few seconds to undo it), and
 * "Clear all" removes every finished analysis after a confirm. Hidden when there are none or
 * the library can't be read.
 */
export function RecentRow() {
  const toast = useToast();
  const [jobs, setJobs] = useState<JobSummary[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [clearing, setClearing] = useState(false);
  /** Removed tiles still offering Undo, by job ID. */
  const [pending, setPending] = useState<ReadonlyMap<string, JobSummary>>(
    () => new Map(),
  );
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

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

  const commit = useCallback(
    (job: JobSummary) => {
      const timer = timers.current.get(job.job_id);
      if (timer) clearTimeout(timer);
      timers.current.delete(job.job_id);
      removeAnalysis(getApiClient(), job)
        .catch((error: unknown) => {
          toast.show(
            `Couldn't remove ${tileTitle(job)}. ${requestErrorMessage(error)}`,
            { tone: "failed" },
          );
        })
        .finally(() => {
          setPending((current) => {
            const next = new Map(current);
            next.delete(job.job_id);
            return next;
          });
          setRefresh((n) => n + 1);
        });
    },
    [toast],
  );

  // Leaving the page (or Next hiding it in an <Activity>) deletes what's waiting for Undo.
  const pendingRef = useRef(pending);
  useLayoutEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  useLayoutEffect(() => {
    const waiting = timers.current;
    return () => {
      for (const job of pendingRef.current.values()) {
        if (waiting.has(job.job_id)) commit(job);
      }
    };
  }, [commit]);

  function remove(job: JobSummary) {
    setPending((current) => new Map(current).set(job.job_id, job));
    timers.current.set(
      job.job_id,
      setTimeout(() => commit(job), UNDO_MS),
    );
  }

  function undo(job: JobSummary) {
    const timer = timers.current.get(job.job_id);
    if (timer) clearTimeout(timer);
    timers.current.delete(job.job_id);
    setPending((current) => {
      const next = new Map(current);
      next.delete(job.job_id);
      return next;
    });
  }

  if (jobs === null) {
    return (
      <section aria-hidden="true" className="flex w-full flex-col gap-4">
        <Skeleton className="h-6 w-20" />
        <div className="grid grid-cols-1 gap-x-5 gap-y-7 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton
              key={i}
              className={`aspect-video rounded-card ${i > 0 ? "max-sm:hidden" : ""}`}
            />
          ))}
        </div>
      </section>
    );
  }
  if (jobs.length === 0) return null;

  const canClear = jobs.some(isRemovable);

  return (
    <section
      aria-labelledby="recent-heading"
      className="flex w-full min-w-0 flex-col gap-4"
    >
      <div className="flex items-center gap-3">
        <h2
          id="recent-heading"
          className="text-title font-semibold text-ink-primary"
        >
          Recent
        </h2>
        <span className="flex-1" />
        {canClear && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setClearing(true)}
            className="text-ink-tertiary"
          >
            <TrashIcon className="size-4" />
            Clear all
          </Button>
        )}
        <Link
          href="/library"
          className={`inline-flex h-8 items-center gap-0.5 rounded-pill pr-1.5 pl-3 text-sm font-medium text-ink-secondary transition-colors hover:text-ink-primary ${FOCUS_RING}`}
        >
          Library
          <ChevronRightIcon className="size-4" />
        </Link>
      </div>
      <ul
        aria-label="Recent analyses"
        className="-mx-4 flex snap-x snap-mandatory [scrollbar-width:none] gap-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:snap-none sm:grid-cols-2 sm:gap-x-5 sm:gap-y-7 sm:overflow-visible sm:px-0 lg:grid-cols-3 xl:grid-cols-4"
      >
        {jobs.map((job) => {
          const title = tileTitle(job);
          const removed = pending.has(job.job_id);
          return (
            <li
              key={job.job_id}
              className="w-[82%] max-w-[22rem] min-w-0 shrink-0 snap-start sm:w-auto sm:max-w-none"
            >
              {removed ? (
                <RemovedSlot title={title} onUndo={() => undo(job)} />
              ) : (
                <MediaTile
                  href={jobHref(job)}
                  src={job.thumbnail_url}
                  cover={
                    job.thumbnail_url ? undefined : <FallbackCover job={job} />
                  }
                  title={title}
                  meta={job.broadcaster_display_name ?? `VOD ${job.video_id}`}
                  tint={job.state === "failed" ? "failed" : undefined}
                  overlays={{
                    center: statusOverlay(job),
                    bottomRight:
                      job.duration_s !== null && job.state === "done" ? (
                        <MediaChip>{formatTime(job.duration_s)}</MediaChip>
                      ) : undefined,
                  }}
                  actions={
                    isRemovable(job) ? (
                      <IconButton
                        label={`Remove ${title}`}
                        size="sm"
                        tooltip={false}
                        onClick={() => remove(job)}
                        className="text-ink-tertiary [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/tile:opacity-100 [@media(hover:hover)]:group-hover/tile:opacity-100"
                      >
                        <TrashIcon />
                      </IconButton>
                    ) : undefined
                  }
                />
              )}
            </li>
          );
        })}
      </ul>
      {clearing && (
        <ClearAllDialog
          onClose={() => setClearing(false)}
          onCleared={({ removed, failed }) => {
            setClearing(false);
            setRefresh((n) => n + 1);
            if (failed > 0) {
              toast.show(
                `Removed ${removed}. ${failed} couldn't be removed while their videos render; try again shortly.`,
                { tone: "failed" },
              );
            } else {
              toast.show(
                removed === 1
                  ? "Removed 1 analysis."
                  : `Removed ${removed} analyses.`,
                { tone: "done" },
              );
            }
          }}
        />
      )}
    </section>
  );
}
