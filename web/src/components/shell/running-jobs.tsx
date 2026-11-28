"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/status";
import { Tooltip } from "@/components/ui/tooltip";
import { getApiClient } from "@/lib/api/client";

export const RUNNING_JOBS_POLL_MS = 10_000;

/** Where the indicator links: the library, filtered to running analyses. */
export const RUNNING_JOBS_HREF = "/library?state=running";

/**
 * How many analyses are running right now. It asks `GET /api/v1/jobs?state=running` every
 * 10 s, only while the page is visible, and once more as soon as it becomes visible again.
 * Errors keep the last count (the screens report a missing server themselves).
 */
export function useRunningJobCount(): number {
  const [count, setCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      try {
        const page = await getApiClient().listJobs({
          state: "running",
          limit: 1,
        });
        if (!cancelled) setCount(page.total);
      } catch {
        // Keep the last count.
      }
      if (!cancelled) timer = setTimeout(poll, RUNNING_JOBS_POLL_MS);
    }

    function onVisibility() {
      if (document.visibilityState === "visible") void poll();
      else clearTimeout(timer);
    }

    void poll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return count;
}

/**
 * "2 running" with a pulsing blue dot, linking to the running analyses. Hidden when nothing
 * runs. `mode="rail"` is the collapsed sidebar's compact form (a dot and the count, with a
 * tooltip); `mode="auto"` switches between the two with the sidebar's state.
 */
export function RunningJobsIndicator({
  count,
  mode,
  onNavigate,
}: {
  count: number;
  mode: "full" | "auto";
  onNavigate?: () => void;
}) {
  if (count <= 0) return null;
  const label = `${count} running`;

  const full = (
    <Link
      href={RUNNING_JOBS_HREF}
      onClick={onNavigate}
      className={`items-center gap-2 rounded-pill bg-status-running-soft px-3 py-1.5 text-xs font-medium text-status-running transition-colors hover:bg-status-running/20 ${FOCUS_RING} ${
        mode === "auto" ? "hidden sidebar-expanded:inline-flex" : "inline-flex"
      }`}
    >
      <StatusDot status="running" />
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
            href={RUNNING_JOBS_HREF}
            aria-label={label}
            className={`inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-pill bg-status-running-soft px-1.5 text-2xs font-semibold text-status-running tabular-nums ${FOCUS_RING}`}
          >
            <StatusDot status="running" />
            <span aria-hidden="true">{count}</span>
          </Link>
        </Tooltip>
      </span>
    </>
  );
}
