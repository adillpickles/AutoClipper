"use client";

// Follow one analysis from the results page (#264): poll the job while it's queued or running,
// then load its result. The job's summary (title, channel and thumbnail, § 3.7) is fetched
// alongside for the header and breadcrumb while the job runs.

import { useEffect, useState } from "react";

import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
} from "@/lib/api/client";
import type { AnalysisResult, Job, JobSummary } from "@/lib/api/types";
import { schedulePoll } from "@/lib/poll";

export type JobResultView =
  | { kind: "loading" }
  | { kind: "active"; job: Job }
  | { kind: "failed"; job: Job }
  /** `job` is the finished job, for its options (the automatic outputs follow them, #268). */
  | { kind: "result"; result: AnalysisResult; job: Job }
  | { kind: "missing"; message: string }
  | { kind: "error"; message: string }
  | { kind: "offline" };

// Back off on network errors (2, 4, 8 s, capped at 10 s) and give up after about a minute (§ 9.1).
const FIRST_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 10_000;
const GIVE_UP_AFTER_MS = 60_000;

export function useJobResult(jobId: string, attempt: number) {
  const [view, setView] = useState<JobResultView>({ kind: "loading" });
  const [summary, setSummary] = useState<JobSummary | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: (() => void) | undefined;
    let failingSince: number | null = null;
    let backoff = FIRST_BACKOFF_MS;
    // The summary is asked for again when the job moves on while it still lacks a title or a
    // thumbnail (a real server fills them in once the VOD is resolved).
    let summaryKey: string | null = null;
    let summaryComplete = false;
    const client = getApiClient();

    function refreshSummary(job: Job) {
      const key = `${job.state}:${job.progress?.stage_index ?? 0}`;
      if (summaryComplete || key === summaryKey) return;
      summaryKey = key;
      client
        .getJobStatuses([jobId])
        .then(([found]) => {
          if (cancelled || !found) return;
          summaryComplete = Boolean(found.title && found.thumbnail_url);
          setSummary(found);
        })
        .catch(() => undefined);
    }

    async function poll() {
      try {
        const job = await client.getJob(jobId);
        if (cancelled) return;
        refreshSummary(job);
        if (job.state === "done") {
          const result = await client.getResult(jobId);
          if (cancelled) return;
          // Coming back to a kept page (the editor's Back) loads the same result again: keep
          // the object on screen, so the clips aren't asked for again.
          setView((current) =>
            current.kind === "result" &&
            current.result.generated_at === result.generated_at
              ? current
              : { kind: "result", result, job },
          );
        } else if (job.state === "failed") {
          setView({ kind: "failed", job });
        } else {
          setView({ kind: "active", job });
          timer = schedulePoll(poll, POLL_INTERVAL_MS);
        }
        // Reset the backoff only after a whole round succeeds, so a failing result fetch backs
        // off and gives up like any other failure.
        failingSince = null;
        backoff = FIRST_BACKOFF_MS;
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiRequestError && error.status === 404) {
          setView({ kind: "missing", message: error.error.message });
          return;
        }
        if (error instanceof ApiRequestError) {
          // The server answered, so it isn't unreachable: it refused or failed.
          setView({ kind: "error", message: error.error.message });
          return;
        }
        failingSince ??= Date.now();
        if (Date.now() - failingSince > GIVE_UP_AFTER_MS) {
          setView({ kind: "offline" });
          return;
        }
        timer = schedulePoll(poll, backoff, { backoff: true });
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }

    void poll();
    return () => {
      cancelled = true;
      timer?.();
    };
  }, [jobId, attempt]);

  return { view, summary, reset: () => setView({ kind: "loading" }) };
}
