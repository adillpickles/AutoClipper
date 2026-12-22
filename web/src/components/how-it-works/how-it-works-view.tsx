"use client";

// `/how-it-works` (#354): one plain sentence and an animated picture of the idea, then one real
// finished analysis in three stages, then the math and the model comparison, collapsed. The
// stream is the newest finished analysis with a saved result, or `?job=` when given.

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { Avatar } from "@/components/ui/avatar";
import { Button, ButtonLink } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { ChevronDownIcon, TimelineIcon } from "@/components/ui/icons";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import {
  getApiClient,
  isMockMode,
  requestErrorMessage,
} from "@/lib/api/client";
import type {
  AnalysisResult,
  JobListResponse,
  JobSummary,
} from "@/lib/api/types";
import { effectiveClipCount } from "@/lib/clip-count";
import { formatSpan } from "@/lib/format";
import { explain } from "@/lib/how-it-works";

import { HeroVisual } from "./hero-visual";
import { StreamExample } from "./stream-example";
import { UnderTheHood } from "./under-the-hood";

const JOBS_PAGE_SIZE = 25;
const MAX_AUTO_SKIP_PAGES = 5;

type JobsLoad =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      jobs: JobSummary[];
      hasMore: boolean;
      nextCursor: string | null;
    };

/**
 * Finished jobs with a saved result, newest first, starting at `startCursor`. Pages holding only
 * jobs without a result are skipped (up to `MAX_AUTO_SKIP_PAGES`).
 */
async function fetchFinishedJobs(
  startCursor: string | null,
  existingIds: ReadonlySet<string>,
): Promise<{
  added: JobSummary[];
  hasMore: boolean;
  nextCursor: string | null;
  error: string | null;
}> {
  const api = getApiClient();
  const seen = new Set(existingIds);
  const added: JobSummary[] = [];
  let cursor = startCursor;
  let hasMore = false;
  for (let page = 0; page < MAX_AUTO_SKIP_PAGES; page += 1) {
    let response: JobListResponse;
    try {
      response = await api.listJobs(
        cursor
          ? { state: "done", limit: JOBS_PAGE_SIZE, before: cursor }
          : { state: "done", limit: JOBS_PAGE_SIZE },
      );
    } catch (error: unknown) {
      return {
        added,
        hasMore: cursor !== null,
        nextCursor: cursor,
        error: requestErrorMessage(error),
      };
    }
    for (const item of response.items) {
      if (item.result_available && !seen.has(item.job_id)) {
        seen.add(item.job_id);
        added.push(item);
      }
    }
    const next =
      response.has_more &&
      response.next_cursor !== null &&
      response.next_cursor !== cursor
        ? response.next_cursor
        : null;
    hasMore = next !== null;
    cursor = next;
    if (added.length > 0 || !hasMore) break;
  }
  return { added, hasMore, nextCursor: cursor, error: null };
}

type ResultLoad =
  | { kind: "ready"; jobId: string; result: AnalysisResult }
  | { kind: "error"; jobId: string; message: string };

function jobLabel(job: JobSummary): string {
  const channel = job.broadcaster_display_name ?? "Stream";
  const title = (job.title ?? `VOD ${job.video_id}`).trim();
  return `${channel} · ${title}`;
}

export function HowItWorksSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-10">
      <span className="sr-only">Loading…</span>
      <Skeleton className="h-16 w-full max-w-xl rounded-card" />
      <Skeleton className="h-56 w-full rounded-large" />
      <Skeleton className="h-80 w-full rounded-large" />
    </div>
  );
}

export function HowItWorksView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedJobId = searchParams.get("job")?.trim() || null;

  const [jobsLoad, setJobsLoad] = useState<JobsLoad>({ kind: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [picked, setPicked] = useState<{
    jobId: string;
    from: string | null;
  } | null>(null);
  const [resultLoad, setResultLoad] = useState<ResultLoad | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetchFinishedJobs(null, new Set()).then((page) => {
      if (cancelled) return;
      if (page.error !== null && page.added.length === 0) {
        setJobsLoad({ kind: "error", message: page.error });
        return;
      }
      setJobsLoad({
        kind: "ready",
        jobs: page.added,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const jobs = jobsLoad.kind === "ready" ? jobsLoad.jobs : [];
  const pickedJobId =
    picked &&
    (picked.from === requestedJobId || picked.jobId === requestedJobId)
      ? picked.jobId
      : null;
  const selectedJobId =
    pickedJobId ?? requestedJobId ?? jobs[0]?.job_id ?? null;

  useEffect(() => {
    if (!selectedJobId) return;
    let cancelled = false;
    getApiClient()
      .getResult(selectedJobId)
      .then((result) => {
        if (!cancelled)
          setResultLoad({ kind: "ready", jobId: selectedJobId, result });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setResultLoad({
            kind: "error",
            jobId: selectedJobId,
            message: requestErrorMessage(error),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedJobId, attempt]);

  const active =
    resultLoad && resultLoad.jobId === selectedJobId ? resultLoad : null;
  // The count chosen last wins over the one the result was saved with, as on the results page.
  const options = jobs.find((j) => j.job_id === selectedJobId)?.options;
  const explanation = useMemo(
    () =>
      active?.kind === "ready"
        ? explain(active.result, effectiveClipCount(active.result, options))
        : null,
    [active, options],
  );

  function retry() {
    setJobsLoad({ kind: "loading" });
    setResultLoad(null);
    setAttempt((n) => n + 1);
  }

  function selectJob(jobId: string) {
    setPicked({ jobId, from: requestedJobId });
    router.replace(`/how-it-works?job=${encodeURIComponent(jobId)}`, {
      scroll: false,
    });
  }

  async function loadMore() {
    if (jobsLoad.kind !== "ready" || !jobsLoad.nextCursor || loadingMore)
      return;
    setLoadingMore(true);
    try {
      const page = await fetchFinishedJobs(
        jobsLoad.nextCursor,
        new Set(jobsLoad.jobs.map((j) => j.job_id)),
      );
      setJobsLoad((current) =>
        current.kind === "ready"
          ? {
              kind: "ready",
              jobs: [...current.jobs, ...page.added],
              hasMore: page.hasMore,
              nextCursor: page.nextCursor,
            }
          : current,
      );
    } finally {
      setLoadingMore(false);
    }
  }

  const waitingForJobs = jobsLoad.kind === "loading" && !requestedJobId;
  const noStream = jobsLoad.kind === "ready" && selectedJobId === null;
  const jobsFailed = jobsLoad.kind === "error" && !requestedJobId;
  // The hero waits for the real stream, so it animates once, with real numbers.
  const heroReady =
    explanation !== null || noStream || jobsFailed || active?.kind === "error";

  const selectedSummary = jobs.find((j) => j.job_id === selectedJobId) ?? null;
  const vod = active?.kind === "ready" ? active.result.vod : null;
  const channel =
    vod?.broadcaster_display_name ??
    selectedSummary?.broadcaster_display_name ??
    "Stream";
  const showPicker =
    jobs.length > 1 || (jobsLoad.kind === "ready" && jobsLoad.hasMore);

  return (
    <div className="flex flex-col gap-10">
      <div className="flex flex-col gap-6">
        <PageHeader
          title="How it works"
          description="AutoClipper finds where chat and voice spike together."
        />
        {heroReady ? (
          <HeroVisual
            key={active?.kind === "ready" ? active.jobId : "shape"}
            explanation={explanation}
          />
        ) : (
          <Skeleton className="h-72 w-full rounded-large sm:h-96" />
        )}
      </div>

      <section aria-labelledby="hiw-example" className="flex flex-col gap-4">
        <h2
          id="hiw-example"
          className="text-title font-semibold text-ink-primary"
        >
          {explanation?.scoredFrom === "most_replayed"
            ? "See it on a real video"
            : "See it on a real stream"}
        </h2>

        {waitingForJobs && <Skeleton className="h-96 w-full rounded-large" />}

        {jobsFailed && (
          <Card tone="panel" padding="md">
            <ErrorState
              title="Couldn’t load your analyses"
              message={jobsLoad.message}
              primaryAction={
                <Button variant="secondary" onClick={retry}>
                  Try again
                </Button>
              }
            />
          </Card>
        )}

        {noStream && (
          <Card tone="panel" padding="md">
            <EmptyState
              icon={<TimelineIcon />}
              title="No finished analysis yet"
              description={
                isMockMode()
                  ? "Analyze a VOD, or run a mock analysis, to see it here."
                  : "Analyze a VOD to see it explained here."
              }
              action={
                <ButtonLink href="/" variant="primary">
                  Analyze a VOD
                </ButtonLink>
              }
            />
          </Card>
        )}

        {selectedJobId && (
          <Card tone="panel" padding="lg" className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <Avatar
                  name={channel}
                  src={selectedSummary?.profile_image_url ?? null}
                  size="md"
                  decorative
                />
                <div className="flex min-w-0 flex-col">
                  <span className="text-label font-semibold text-ink-primary">
                    {channel}
                  </span>
                  {vod && (
                    <span className="text-sm text-ink-secondary">
                      {vod.title} · {formatSpan(vod.duration_s)}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {showPicker && (
                  <Menu
                    label="Choose a stream"
                    align="end"
                    className="max-w-[min(28rem,calc(100vw-2rem))]"
                    trigger={(props) => (
                      <Button {...props} variant="secondary" size="sm">
                        Change stream
                        <ChevronDownIcon className="size-4" />
                      </Button>
                    )}
                  >
                    {jobs.map((job) => (
                      <MenuItem
                        key={job.job_id}
                        checked={job.job_id === selectedJobId}
                        onSelect={() => selectJob(job.job_id)}
                      >
                        {jobLabel(job)}
                      </MenuItem>
                    ))}
                    {jobsLoad.kind === "ready" && jobsLoad.hasMore && (
                      <>
                        <MenuSeparator />
                        <MenuItem
                          disabled={loadingMore}
                          onSelect={() => void loadMore()}
                        >
                          {loadingMore ? "Loading…" : "Show older streams"}
                        </MenuItem>
                      </>
                    )}
                  </Menu>
                )}
                <ButtonLink
                  href={`/jobs/${encodeURIComponent(selectedJobId)}/results`}
                  variant="secondary"
                  size="sm"
                >
                  Open results
                </ButtonLink>
              </div>
            </div>

            {active === null && (
              <Skeleton className="h-80 w-full rounded-card" />
            )}

            {active?.kind === "error" && (
              <ErrorState
                title="Couldn’t load this analysis"
                message={active.message}
                primaryAction={
                  <Button variant="secondary" onClick={retry}>
                    Try again
                  </Button>
                }
              />
            )}

            {active?.kind === "ready" && explanation && (
              <StreamExample
                key={active.jobId}
                jobId={active.jobId}
                explanation={explanation}
              />
            )}
          </Card>
        )}
      </section>

      <UnderTheHood explanation={explanation} />
    </div>
  );
}
