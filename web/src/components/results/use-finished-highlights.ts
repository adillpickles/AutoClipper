"use client";

import { useEffect, useState } from "react";

import { getApiClient } from "@/lib/api/client";

/**
 * The length of the job's newest finished highlights video (its file still on disk), or null
 * when it has none: for the results toolbar's "ready" mark. Asked again whenever `recheck`
 * changes (the dialog closing, another clip finishing); a failed check keeps what it knew.
 */
export function useFinishedHighlights(
  jobId: string,
  recheck: unknown,
): number | null {
  const [durationS, setDurationS] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => getApiClient().getJobStatuses([jobId]))
      .then(([summary]) => {
        if (cancelled) return;
        const finished = (summary?.highlights ?? [])
          .filter((entry) => entry.state === "done" && entry.file_available)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
        setDurationS(finished ? (finished.duration_s ?? 0) : null);
      })
      .catch(() => {
        // Unknown: the button stays as it was.
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, recheck]);
  return durationS;
}
