// Helpers for tests of the results page (#264): a `useSearchParams` that follows
// `history.pushState`, `replaceState` and Back (as Next's router does in the browser), and the
// job a finished results page polls first.

import { useSyncExternalStore } from "react";

import type { Job, JobSummary } from "@/lib/api/types";

const listeners = new Set<() => void>();
let patched = false;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const notify = () => listeners.forEach((listener) => listener());

/**
 * Make `history.pushState`, `replaceState` and Back notify `useTestSearchParams`, and start at
 * `path`. jsdom changes `location` on them but nothing tells React, unlike Next's router.
 */
export function startAt(path: string) {
  if (!patched) {
    patched = true;
    for (const method of ["pushState", "replaceState"] as const) {
      const original = window.history[method].bind(window.history);
      window.history[method] = (...args) => {
        original(...args);
        notify();
      };
    }
    window.addEventListener("popstate", notify);
  }
  window.history.replaceState(null, "", path);
}

/** A stand-in for `next/navigation`'s `useSearchParams`. */
export function useTestSearchParams(): URLSearchParams {
  const search = useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => "",
  );
  return new URLSearchParams(search);
}

/** A stand-in for `next/navigation`'s `usePathname`. */
export function useTestPathname(): string {
  return useSyncExternalStore(
    subscribe,
    () => window.location.pathname,
    () => "/",
  );
}

export function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    job_id: "job_1",
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    warnings: [],
    error: null,
    created_at: "2026-11-20T11:59:00Z",
    started_at: "2026-11-20T11:59:02Z",
    updated_at: "2026-11-20T12:00:00Z",
    finished_at: "2026-11-20T12:00:00Z",
    queue_position: null,
    ...overrides,
  };
}

export function makeSummary(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    job_id: "job_1",
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    title: "Synthetic stream 1",
    broadcaster_id: "9100000001",
    broadcaster_display_name: "user_001",
    duration_s: 360,
    thumbnail_url: null,
    candidate_count: 1,
    result_available: true,
    export_count: 0,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-11-20T11:59:00Z",
    started_at: "2026-11-20T11:59:02Z",
    updated_at: "2026-11-20T12:00:00Z",
    finished_at: "2026-11-20T12:00:00Z",
    ...overrides,
  };
}
