"use client";

import { useEffect, useState } from "react";

import { getApiClient } from "@/lib/api/client";
import { renderPercent } from "@/lib/render-progress";
import type { HighlightsRender } from "@/lib/use-highlights-render";

/** What the job's highlights videos look like on the server, as the results toolbar needs it. */
export interface FinishedHighlights {
  /** The length of the newest finished video (its file still on disk), or null when none. */
  readyS: number | null;
  /**
   * The newest render the user asked for that's still queued or running, or null: the results
   * page picks it up (after a reload, or coming back from the editor) so the toolbar follows it.
   * The job's own automatic video (and any render from an older server, which doesn't mark them)
   * is left to the dialog, which moves a waiting automatic one up the queue.
   */
  activeId: string | null;
}

const NOTHING: FinishedHighlights = { readyS: null, activeId: null };

/**
 * The job's newest finished highlights video and the render still on its way, from its status:
 * for the results toolbar. Asked again whenever `recheck` changes (the dialog closing, another
 * clip finishing, the followed render finishing); a failed check keeps what it knew.
 */
export function useFinishedHighlights(
  jobId: string,
  recheck: unknown,
): FinishedHighlights {
  const [known, setKnown] = useState<FinishedHighlights>(NOTHING);
  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => getApiClient().getJobStatuses([jobId]))
      .then(([summary]) => {
        if (cancelled) return;
        const newestFirst = [...(summary?.highlights ?? [])].sort((a, b) =>
          b.created_at.localeCompare(a.created_at),
        );
        const finished = newestFirst.find(
          (entry) => entry.state === "done" && entry.file_available,
        );
        const active = newestFirst.find(
          (entry) =>
            (entry.state === "queued" || entry.state === "running") &&
            // Only one the server marks as the user's: an older server doesn't say.
            entry.automatic === false,
        );
        setKnown({
          readyS: finished ? (finished.duration_s ?? 0) : null,
          activeId: active?.render_id ?? null,
        });
      })
      .catch(() => {
        // Unknown: the button stays as it was.
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, recheck]);
  return known;
}

/** The highlights button's state in the results toolbar (#352). */
export type HighlightsStatus =
  | { kind: "none" }
  | { kind: "queued" }
  /** `percent`: 0–100 over the whole render, or null before the first update. */
  | { kind: "rendering"; percent: number | null }
  | { kind: "ready"; durationS: number }
  | { kind: "failed" };

/**
 * The toolbar's state from the render the page follows, else the newest finished video on the
 * server (`readyS`).
 */
export function highlightsStatusOf(
  render: HighlightsRender,
  readyS: number | null,
): HighlightsStatus {
  switch (render.phase) {
    case "starting":
      return { kind: "queued" };
    case "following":
      switch (render.video.state) {
        case "queued":
          return { kind: "queued" };
        case "running":
          return {
            kind: "rendering",
            percent: renderPercent(render.video.progress),
          };
        case "done":
          return { kind: "ready", durationS: render.video.duration_s ?? 0 };
      }
      break;
    case "failed":
      return { kind: "failed" };
  }
  return readyS === null
    ? { kind: "none" }
    : { kind: "ready", durationS: readyS };
}
