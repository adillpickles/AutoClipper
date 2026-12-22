// Window events the API client fires so parts of the page that show job state (the sidebar's
// running-jobs indicator) can refresh at once instead of waiting for their next poll.

import type { ApiClient } from "@/lib/api/client";

/** Fired on `window` after a job is created, re-analyzed or deleted. */
export const JOBS_CHANGED_EVENT = "autoclipper:jobs-changed";

const JOB_MUTATIONS: ReadonlySet<string> = new Set([
  "createJob",
  "reanalyzeJob",
  "deleteJob",
]);

export function notifyJobsChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(JOBS_CHANGED_EVENT));
}

/** Calls `onChange` whenever jobs change; returns the unsubscribe function. */
export function onJobsChanged(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(JOBS_CHANGED_EVENT, onChange);
  return () => window.removeEventListener(JOBS_CHANGED_EVENT, onChange);
}

/**
 * Wrap a client so `createJob`, `reanalyzeJob` and `deleteJob` fire `JOBS_CHANGED_EVENT` once
 * they succeed. Every other method passes straight through.
 */
export function withJobEvents(client: ApiClient): ApiClient {
  return new Proxy(client, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof key !== "string" || typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (!JOB_MUTATIONS.has(key)) return method.bind(target);
      return async (...args: unknown[]) => {
        const result = await method.apply(target, args);
        notifyJobsChanged();
        return result;
      };
    },
  });
}
