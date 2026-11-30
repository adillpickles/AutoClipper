"use client";

import Link from "next/link";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/status";
import { Tooltip } from "@/components/ui/tooltip";
import { getApiClient } from "@/lib/api/client";
import { onJobsChanged } from "@/lib/api/events";

/** How often the indicator checks while nothing is active. */
export const RUNNING_JOBS_POLL_MS = 10_000;
/** How often it checks while something is running or queued. */
export const ACTIVE_JOBS_POLL_MS = 4_000;
/** The first retry after a failed check; it doubles up to the idle interval. */
export const FAILED_POLL_RETRY_MS = 2_000;
/** A navigation checks again only if the last check started at least this long ago. */
export const NAVIGATION_REFRESH_MIN_MS = 2_000;

export interface ActiveJobs {
  running: number;
  queued: number;
}

const NO_JOBS: ActiveJobs = { running: 0, queued: 0 };

/** Shared by the desktop sidebar and the mobile drawer, so the shell polls once. */
export const ActiveJobsContext = createContext<ActiveJobs>(NO_JOBS);

/** Where the indicator links: the library, filtered to what's active. */
export function activeJobsHref(jobs: ActiveJobs): string {
  return `/library?state=${jobs.running > 0 || jobs.queued === 0 ? "running" : "queued"}`;
}

/** "2 running", "1 queued", "2 running · 1 queued". */
export function activeJobsLabel(jobs: ActiveJobs): string {
  const parts: string[] = [];
  if (jobs.running > 0) parts.push(`${jobs.running} running`);
  if (jobs.queued > 0) parts.push(`${jobs.queued} queued`);
  return parts.join(" · ");
}

/**
 * How many analyses are running and queued. It asks `GET /api/v1/jobs?state=running` (and
 * `queued`) every 10 s while nothing is active and every 4 s while something is, only while
 * the page is visible; at once when the page becomes visible again and when the API client
 * creates, re-analyzes or deletes a job. `refresh()` (the shell calls it on every navigation)
 * checks again unless a check started in the last 2 s, so creating a job and then opening the
 * library asks once. A failed check keeps the last counts and retries after 2 s, then 4 s and 8 s,
 * up to the idle 10 s; the screens report a missing server themselves.
 */
export function useActiveJobs(): { jobs: ActiveJobs; refresh: () => void } {
  const [jobs, setJobs] = useState<ActiveJobs>(NO_JOBS);
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Only the newest request may update the counts.
    let generation = 0;
    let lastStartedAt = -Infinity;
    let failedDelay = 0;

    async function poll() {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      const current = ++generation;
      lastStartedAt = Date.now();
      let active = false;
      let delay: number;
      try {
        const api = getApiClient();
        const [running, queued] = await Promise.all([
          api.listJobs({ state: "running", limit: 1 }),
          api.listJobs({ state: "queued", limit: 1 }),
        ]);
        if (cancelled || current !== generation) return;
        active = running.total + queued.total > 0;
        setJobs((previous) =>
          previous.running === running.total && previous.queued === queued.total
            ? previous
            : { running: running.total, queued: queued.total },
        );
        failedDelay = 0;
        delay = active ? ACTIVE_JOBS_POLL_MS : RUNNING_JOBS_POLL_MS;
      } catch {
        if (cancelled || current !== generation) return;
        failedDelay =
          failedDelay === 0
            ? FAILED_POLL_RETRY_MS
            : Math.min(failedDelay * 2, RUNNING_JOBS_POLL_MS);
        delay = failedDelay;
      }
      timer = setTimeout(poll, delay);
    }

    function onVisibility() {
      if (document.visibilityState === "visible") void poll();
      else clearTimeout(timer);
    }

    refreshRef.current = () => {
      if (Date.now() - lastStartedAt >= NAVIGATION_REFRESH_MIN_MS) void poll();
    };
    void poll();
    const stopListening = onJobsChanged(() => void poll());
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      refreshRef.current = () => {};
      stopListening();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const refresh = useCallback(() => refreshRef.current(), []);
  return { jobs, refresh };
}

/**
 * "2 running" with a pulsing blue dot (or "1 queued" in yellow), linking to those analyses.
 * Hidden when nothing is active. `mode="auto"` is the desktop sidebar: the full pill when
 * expanded, a compact dot and count with a tooltip on the rail. The rail's count is the one its
 * dot stands for (running next to the blue dot, else queued next to the yellow one); its name
 * and tooltip say both ("2 running · 5 queued").
 */
export function RunningJobsIndicator({
  mode,
  onNavigate,
}: {
  mode: "full" | "auto";
  onNavigate?: () => void;
}) {
  const jobs = useContext(ActiveJobsContext);
  const total = jobs.running + jobs.queued;
  if (total <= 0) return null;
  const label = activeJobsLabel(jobs);
  const href = activeJobsHref(jobs);
  const status = jobs.running > 0 ? "running" : "queued";
  const compactCount = status === "running" ? jobs.running : jobs.queued;
  const tint =
    status === "running"
      ? "bg-status-running-soft text-status-running hover:bg-status-running/20"
      : "bg-status-queued-soft text-status-queued hover:bg-status-queued/20";

  const full = (
    <Link
      href={href}
      onClick={onNavigate}
      className={`items-center gap-2 rounded-pill px-3 py-1.5 text-2xs font-medium whitespace-nowrap transition-colors ${tint} ${FOCUS_RING} ${
        mode === "auto" ? "hidden sidebar-expanded:inline-flex" : "inline-flex"
      }`}
    >
      <StatusDot status={status} pulse={status === "running"} />
      {label}
    </Link>
  );

  if (mode === "full") return full;

  return (
    <>
      {full}
      <span className="sidebar-expanded:hidden">
        <Tooltip content={label} side="right">
          <Link
            href={href}
            aria-label={label}
            className={`inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-pill px-1.5 text-2xs font-semibold tabular-nums ${tint} ${FOCUS_RING}`}
          >
            <StatusDot status={status} pulse={status === "running"} />
            <span aria-hidden="true">{compactCount}</span>
          </Link>
        </Tooltip>
      </span>
    </>
  );
}
