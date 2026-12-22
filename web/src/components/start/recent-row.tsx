"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { MAIN_CONTENT_ID } from "@/components/shell/main-content";
import { Avatar } from "@/components/ui/avatar";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { useEdgeFade } from "@/components/ui/edge-fade";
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
import { isYouTubeVideoId, videoFallbackTitle } from "@/lib/api/vod";
import { formatTime, localFileName } from "@/lib/format";
import { schedulePoll } from "@/lib/poll";
import { blockInSample } from "@/lib/sample-mode";

import { outputTone, toneStyle } from "./output-tone";
import {
  clearAnalyses,
  isRemovable,
  planClear,
  removeAnalysis,
  type ClearOutcome,
  type ClearPlan,
} from "./remove-analyses";

/** How many recent analyses the start page shows: two rows of four on a wide screen. */
export const RECENT_COUNT = 8;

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
  return localFileName(job.video_path) ?? videoFallbackTitle(job.video_id);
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
 * avatar, or "Twitch VOD" / "YouTube video" / "Your file", on a wash of the color of what the job makes. Without
 * `emblem` (a status pill sits in the middle) only the wash, so nothing peeks out around the pill.
 */
function FallbackCover({ job, emblem }: { job: JobSummary; emblem: boolean }) {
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
      {emblem &&
        (name ? (
          <Avatar
            src={job.profile_image_url ?? null}
            name={name}
            size="xl"
            decorative
          />
        ) : (
          <span className="text-label font-medium text-ink-secondary">
            {localFileName(job.video_path)
              ? "Your file"
              : isYouTubeVideoId(job.video_id)
                ? "YouTube video"
                : "Twitch VOD"}
          </span>
        ))}
    </span>
  );
}

/** What a remove or clear says it does, in the library's words, so both pages read alike. */
const REMOVE_TEXT =
  "Removes this VOD's analyses and clips from the library. Downloaded chat and audio are kept.";
const REMOVE_VIDEO_TEXT =
  "Removes this video's analyses and clips from the library. Downloaded video and audio are kept.";

function vods(count: number): string {
  return count === 1 ? "1 VOD" : `${count} VODs`;
}

type Removal = { job: JobSummary; pending: boolean; error: string | null };

/** Confirm removing one Recent tile. */
function RemoveDialog({
  removal,
  onConfirm,
  onClose,
}: {
  removal: Removal;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const youtube = isYouTubeVideoId(removal.job.video_id);
  const close = () => {
    if (!removal.pending) onClose();
  };
  return (
    <Dialog labelledBy={titleId} describedBy={descriptionId} onClose={close}>
      <DialogHeader
        titleId={titleId}
        title={youtube ? "Remove this video?" : "Remove this VOD?"}
        description={tileTitle(removal.job)}
        onClose={close}
      />
      <div className="flex flex-col gap-3 px-5 pb-2 text-sm text-ink-secondary sm:px-6">
        <p id={descriptionId} className="text-pretty">
          {youtube ? REMOVE_VIDEO_TEXT : REMOVE_TEXT}
        </p>
        {removal.error && (
          <p role="alert" className="font-medium text-status-failed">
            {removal.error}
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-5 pt-3 pb-5 sm:px-6">
        <Button variant="secondary" disabled={removal.pending} onClick={close}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={removal.pending}
          aria-busy={removal.pending || undefined}
          onClick={onConfirm}
        >
          {removal.pending ? "Removing…" : "Remove"}
        </Button>
      </div>
    </Dialog>
  );
}

type ClearPhase =
  | { kind: "counting" }
  | { kind: "ready"; plan: ClearPlan }
  | { kind: "clearing"; done: number; total: number }
  | { kind: "failed"; message: string };

/**
 * "Clear all": a confirm that counts what it removes, by VOD, then removes exactly that (never a
 * job that was still running when it counted), with its progress in the same count.
 */
function ClearAllDialog({
  onClose,
  onCleared,
}: {
  onClose: () => void;
  onCleared: (outcome: ClearOutcome) => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const [phase, setPhase] = useState<ClearPhase>({ kind: "counting" });

  useEffect(() => {
    let cancelled = false;
    planClear(getApiClient())
      .then((plan) => {
        if (!cancelled) setPhase({ kind: "ready", plan });
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setPhase({ kind: "failed", message: requestErrorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function clear(plan: ClearPlan) {
    const total = plan.vodCount;
    setPhase({ kind: "clearing", done: 0, total });
    const outcome = await clearAnalyses(getApiClient(), plan, (done) =>
      setPhase({ kind: "clearing", done, total }),
    );
    onCleared(outcome);
  }

  const clearing = phase.kind === "clearing";
  let description: string;
  if (phase.kind === "counting") description = "Counting your analyses…";
  else if (phase.kind === "failed") description = phase.message;
  else if (phase.kind === "clearing")
    description = `Removing ${Math.min(phase.done + 1, phase.total)} of ${vods(phase.total)}…`;
  else if (phase.plan.vodCount === 0)
    description =
      "Nothing to clear: analyses that are still running can't be removed.";
  else {
    const running = phase.plan.activeIds.size;
    description = `Removes the analyses and clips of ${vods(
      phase.plan.vodCount,
    )} from the library. Downloaded chat and audio are kept.${
      running > 0
        ? ` ${running} still running ${running === 1 ? "stays" : "stay"}.`
        : ""
    }`;
  }
  const close = () => {
    if (!clearing) onClose();
  };

  return (
    <Dialog labelledBy={titleId} describedBy={descriptionId} onClose={close}>
      <DialogHeader
        titleId={titleId}
        title="Clear all analyses?"
        descriptionId={descriptionId}
        description={
          <span
            role={phase.kind === "failed" ? "alert" : undefined}
            className={phase.kind === "failed" ? "text-status-failed" : ""}
          >
            {description}
          </span>
        }
        onClose={close}
      />
      <div className="flex flex-wrap items-center justify-end gap-2 px-5 pt-1 pb-5 sm:px-6">
        <Button variant="secondary" disabled={clearing} onClick={close}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={phase.kind !== "ready" || phase.plan.vodCount === 0}
          aria-busy={clearing || undefined}
          onClick={() => {
            if (phase.kind === "ready") void clear(phase.plan);
          }}
        >
          {clearing ? "Clearing…" : "Clear all"}
        </Button>
      </div>
    </Dialog>
  );
}

/** Where focus goes when a removal leaves nothing to land on: the page itself. */
const FOCUS_PAGE = "";

/** The newest analyses, and whether the library has anything "Clear all" could remove. */
async function loadRecent(): Promise<{
  items: JobSummary[];
  clearable: boolean;
}> {
  const client = getApiClient();
  const [recent, done, failed] = await Promise.all([
    client.listJobs({ limit: RECENT_COUNT }),
    client.listJobs({ state: "done", limit: 1 }).catch(() => null),
    client.listJobs({ state: "failed", limit: 1 }).catch(() => null),
  ]);
  const items = recent.items.slice(0, RECENT_COUNT);
  return {
    items,
    clearable:
      done && failed ? done.total + failed.total > 0 : items.some(isRemovable),
  };
}

/**
 * "Recent" under the composer, as wide as the page: the newest analyses as big thumbnails (a
 * sideways row on a phone, a grid from 640px), each opening its job's page, with the progress
 * on the cover while it runs. A finished one can be removed after a confirm, and "Clear all"
 * removes every finished analysis in the library after a confirm that counts them. Hidden when
 * there are none or the library can't be read.
 */
export function RecentRow() {
  const toast = useToast();
  const [jobs, setJobs] = useState<JobSummary[] | null>(null);
  const [clearable, setClearable] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [clearing, setClearing] = useState(false);
  const [removal, setRemoval] = useState<Removal | null>(null);
  /** A job whose tile link takes focus once the list shows it, or `FOCUS_PAGE`. */
  const focusAfter = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  // On a phone the covers are one row that scrolls sideways, fading at the edge that has more
  // (from 640px they're a grid, which never overflows, so there's no fade).
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLUListElement>();
  const setList = useCallback(
    (element: HTMLUListElement | null) => {
      listRef.current = element;
      fadeTarget(element);
    },
    [fadeTarget],
  );

  useEffect(() => {
    let cancelled = false;
    loadRecent()
      .then((next) => {
        if (cancelled) return;
        setJobs(next.items);
        setClearable(next.clearable);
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

  // After a removal, focus the next tile (the dialog's own return target is gone), or the page.
  useEffect(() => {
    const wanted = focusAfter.current;
    if (wanted === null) return;
    focusAfter.current = null;
    const target =
      wanted === FOCUS_PAGE
        ? document.getElementById(MAIN_CONTENT_ID)
        : listRef.current?.querySelector<HTMLElement>(
            `[data-job-id=${JSON.stringify(wanted)}] [data-tile-open]`,
          );
    target?.focus();
  }, [jobs]);

  async function confirmRemove() {
    if (!removal || removal.pending) return;
    const { job } = removal;
    setRemoval({ job, pending: true, error: null });
    try {
      await removeAnalysis(getApiClient(), job);
    } catch (error) {
      setRemoval({ job, pending: false, error: requestErrorMessage(error) });
      return;
    }
    const current = jobs ?? [];
    const index = current.findIndex((item) => item.job_id === job.job_id);
    const neighbour = current[index + 1] ?? current[index - 1];
    focusAfter.current = neighbour?.job_id ?? FOCUS_PAGE;
    setJobs(current.filter((item) => item.job_id !== job.job_id));
    setRemoval(null);
    setRefresh((n) => n + 1);
  }

  async function cleared(outcome: ClearOutcome) {
    let next: Awaited<ReturnType<typeof loadRecent>> | null = null;
    try {
      next = await loadRecent();
    } catch {
      // The next poll or visit shows the list.
    }
    // On a failure focus goes back to "Clear all", to try again; else to the first tile left.
    if (outcome.failed === 0) {
      focusAfter.current = next?.items[0]?.job_id ?? FOCUS_PAGE;
    }
    setJobs(next ? next.items : (current) => current);
    if (next) setClearable(next.clearable);
    setClearing(false);
    toast.show(
      outcome.failed > 0
        ? `Removed ${vods(outcome.removed)}. ${vods(outcome.failed)} couldn't be removed: ${outcome.error ?? "the server refused."}`
        : `Removed ${vods(outcome.removed)}.`,
      { tone: outcome.failed > 0 ? "failed" : "done" },
    );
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
        {clearable && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (!blockInSample("delete")) setClearing(true);
            }}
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
        ref={setList}
        style={fadeStyle}
        aria-label="Recent analyses"
        // The scroll padding matches the side padding, so on a phone the row rests with its first
        // tile inside the padding (a mandatory snap without it scrolls the row 16 px on load).
        className="-mx-4 flex snap-x snap-mandatory scroll-px-4 [scrollbar-width:none] gap-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:snap-none sm:scroll-px-0 sm:grid-cols-2 sm:gap-x-5 sm:gap-y-7 sm:overflow-visible sm:px-0 lg:grid-cols-3 xl:grid-cols-4"
      >
        {jobs.map((job) => {
          const title = tileTitle(job);
          const status = statusOverlay(job);
          return (
            <li
              key={job.job_id}
              data-job-id={job.job_id}
              className="w-[82%] max-w-[22rem] min-w-0 shrink-0 snap-start sm:w-auto sm:max-w-none"
            >
              <MediaTile
                href={jobHref(job)}
                src={job.thumbnail_url}
                cover={
                  job.thumbnail_url ? undefined : (
                    <FallbackCover job={job} emblem={status === null} />
                  )
                }
                title={title}
                meta={
                  job.broadcaster_display_name ??
                  videoFallbackTitle(job.video_id)
                }
                tint={job.state === "failed" ? "failed" : undefined}
                overlays={{
                  center: status,
                  // The VOD's length whenever it's known, running or not, as in the Library.
                  bottomRight:
                    job.duration_s !== null ? (
                      <MediaChip>{formatTime(job.duration_s)}</MediaChip>
                    ) : undefined,
                }}
                actions={
                  isRemovable(job) ? (
                    <IconButton
                      label={`Remove ${title}`}
                      size="sm"
                      tooltip={false}
                      onClick={() => {
                        // Sample mode (#347): read-only; the note says so.
                        if (blockInSample("delete")) return;
                        setRemoval({ job, pending: false, error: null });
                      }}
                      className="text-ink-tertiary [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/tile:opacity-100 [@media(hover:hover)]:group-hover/tile:opacity-100"
                    >
                      <TrashIcon />
                    </IconButton>
                  ) : undefined
                }
              />
            </li>
          );
        })}
      </ul>
      {removal && (
        <RemoveDialog
          removal={removal}
          onConfirm={() => void confirmRemove()}
          onClose={() => setRemoval(null)}
        />
      )}
      {clearing && (
        <ClearAllDialog
          onClose={() => setClearing(false)}
          onCleared={(outcome) => void cleared(outcome)}
        />
      )}
    </section>
  );
}
