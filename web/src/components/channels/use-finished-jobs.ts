"use client";

import { useEffect, useMemo, useState } from "react";

import { getApiClient } from "@/lib/api/client";

// An analyzed VOD the listing names no job for (`last_job_id` is null: a server that only knows
// this session's jobs, § 9.7) still opens its results when the Library has a finished job for
// it: one `GET /jobs?q=<video_id>` per such VOD, remembered for the tab's life.

const found = new Map<string, string | null>();
const asking = new Set<string>();
const listeners = new Set<() => void>();

/** For tests: forget what was looked up. */
export function resetFinishedJobs(): void {
  found.clear();
  asking.clear();
}

async function lookUp(ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    try {
      const page = await getApiClient().listJobs({ q: id, limit: 10 });
      const job = page.items.find(
        (item) =>
          item.video_id === id &&
          item.state === "done" &&
          item.result_available,
      );
      found.set(id, job?.job_id ?? null);
    } catch {
      // Asked again the next time a page needs it.
    } finally {
      asking.delete(id);
    }
    for (const listener of listeners) listener();
  }
}

/**
 * The finished job (done, with its result on disk) of each VOD in `videoIds`, or null when the
 * Library has none (it was analyzed outside the app) or the lookup hasn't answered yet.
 */
export function useFinishedJobs(
  videoIds: readonly string[],
): Readonly<Record<string, string | null>> {
  const key = [...new Set(videoIds)].sort().join(",");
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const listener = () => setVersion((value) => value + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!key) return;
    const missing = key
      .split(",")
      .filter((id) => !found.has(id) && !asking.has(id));
    if (missing.length === 0) return;
    for (const id of missing) asking.add(id);
    void lookUp(missing);
  }, [key]);

  return useMemo(() => {
    const result: Record<string, string | null> = {};
    for (const id of key ? key.split(",") : []) {
      result[id] = found.get(id) ?? null;
    }
    return result;
    // `version` re-reads the map after each answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version]);
}
