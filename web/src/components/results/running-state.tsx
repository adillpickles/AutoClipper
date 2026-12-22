"use client";

// The results page while its analysis is queued or running (#307): the VOD once and big, with
// the current step drawn as a scene on its thumbnail; beside it the title and the five steps
// (Fetch, Chat, Audio, Analyze, Render), each saying what it does, the current one animated
// with its bar, and one quiet line with the place in line or about how long is left. When the
// analysis finishes, the results page swaps this for the clips. A failed analysis keeps the
// same layout: the step it stopped at in red, what went wrong, and what to do next.

import { useId } from "react";

import { Button, ButtonLink } from "@/components/ui/button";
import { ClockIcon } from "@/components/ui/icons";
import {
  formatEstimate,
  useSteadyEstimate,
} from "@/components/progress/estimate";
import { StageScene } from "@/components/progress/stage-scene";
import { StepList } from "@/components/progress/step-list";
import {
  announcement,
  locate,
  queueLine,
  renderAbout,
  hasOwnVideo,
  isYouTubeJob,
  YOUTUBE_ABOUT,
  stepFraction,
  stepStatuses,
  STEPS,
} from "@/components/progress/steps";
import { VodHero, type HeroSummary } from "@/components/progress/vod-hero";
import type { Job } from "@/lib/api/types";
import { analysisRange } from "@/lib/format";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

type Summary = HeroSummary;

export function RunningState({ job, summary }: { job: Job; summary: Summary }) {
  const animated = !usePrefersReducedMotion();
  const queued = job.state === "queued";
  const youtube = isYouTubeJob(job);
  const at = locate(job.progress, {
    ownVideo: hasOwnVideo(job),
    youtube,
  });
  // One reading per poll: each poll hands over a new job object.
  const etaS = useSteadyEstimate(
    queued ? null : (job.progress?.eta_s ?? null),
    job,
  );
  const sceneStep = queued ? null : STEPS[at?.index ?? 0].key;
  return (
    <VodHero
      videoId={job.video_id}
      summary={summary}
      range={analysisRange(job.options, summary?.duration_s)}
      muted={queued}
      scene={
        sceneStep && (
          <StageScene key={sceneStep} step={sceneStep} animated={animated} />
        )
      }
    >
      <StepList
        statuses={stepStatuses(job)}
        activity={at?.activity ?? (queued ? null : "Starting")}
        fraction={stepFraction(job.progress)}
        warnings={job.warnings}
        about={{
          ...(youtube ? YOUTUBE_ABOUT : {}),
          render: renderAbout(job.options, summary?.duration_s),
        }}
        youtube={youtube}
        animated={animated}
      />
      {queued ? (
        <p
          data-testid="job-step"
          className="flex items-center gap-2 text-sm font-medium text-status-queued"
        >
          <ClockIcon />
          {queueLine(job.queue_position)}
        </p>
      ) : (
        etaS !== null && (
          <p
            data-testid="job-estimate"
            className="flex items-center gap-2 text-sm text-ink-secondary"
          >
            <ClockIcon />
            {formatEstimate(etaS)}
          </p>
        )
      )}
      {/* Step changes are announced once each; percentages and estimates aren't. */}
      <p
        className="sr-only"
        aria-live="polite"
        data-testid="progress-announcer"
      >
        {announcement(job)}
      </p>
    </VodHero>
  );
}

/**
 * Failures that trying again can fix (api-contract.md § 3.5): Twitch or a tool failing for a
 * while, a server restart, a bug. Unknown codes count too. The others (`vod_unavailable`,
 * `vod_unsupported`, `video_mismatch`, `invalid_range`, `no_usable_signals`) fail the same way
 * again.
 */
const PERMANENT_FAILURES = new Set([
  "vod_unavailable",
  "vod_unsupported",
  "video_mismatch",
  "invalid_range",
  "no_usable_signals",
]);

export function retryMayHelp(job: Pick<Job, "error">): boolean {
  const code = job.error?.code;
  return !code || !PERMANENT_FAILURES.has(code);
}

/** "The analysis stopped at the Audio step", or just "The analysis stopped" before any step. */
export function stoppedTitle(job: Pick<Job, "progress">): string {
  const at = locate(job.progress);
  return at
    ? `The analysis stopped at the ${STEPS[at.index].label} step`
    : "The analysis stopped";
}

export function FailedState({
  job,
  summary,
  onRetry,
  retrying,
  retryError,
}: {
  job: Job;
  summary: Summary;
  onRetry: () => void;
  retrying: boolean;
  retryError: string | null;
}) {
  const animated = !usePrefersReducedMotion();
  const headingId = useId();
  const retryFirst = retryMayHelp(job);
  const youtube = isYouTubeJob(job);
  const at = locate(job.progress, {
    ownVideo: hasOwnVideo(job),
    youtube,
  });
  const tryAgain = (
    <Button
      variant={retryFirst ? "primary" : "ghost"}
      disabled={retrying}
      onClick={onRetry}
    >
      {retrying ? "Starting…" : "Try again"}
    </Button>
  );
  const another = (
    <ButtonLink href="/" variant={retryFirst ? "ghost" : "primary"}>
      {youtube ? "Analyze another video" : "Analyze another VOD"}
    </ButtonLink>
  );
  return (
    <VodHero videoId={job.video_id} summary={summary} muted>
      <StepList
        statuses={stepStatuses(job)}
        activity={at?.activity ?? null}
        fraction={null}
        warnings={job.warnings}
        about={{
          ...(youtube ? YOUTUBE_ABOUT : {}),
          render: renderAbout(job.options, summary?.duration_s),
        }}
        youtube={youtube}
        animated={animated}
      />
      {/* What went wrong and what to do: the server's message, then the action that can help
          first. Only the heading and the message are the alert, so pressing a button doesn't
          make a screen reader read the block again. A re-analysis that couldn't start says so
          under the actions, in its own alert, so only that line is announced. */}
      <div className="flex flex-col gap-3">
        <section aria-labelledby={headingId} className="flex flex-col gap-4">
          <div role="alert" className="flex flex-col gap-1">
            <h2
              id={headingId}
              className="text-label font-semibold text-balance text-status-failed"
            >
              {stoppedTitle(job)}
            </h2>
            <p className="text-sm text-pretty break-words text-ink-secondary">
              {job.error?.message ??
                (youtube
                  ? "Something went wrong while analyzing this video."
                  : "Something went wrong while analyzing this VOD.")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {retryFirst ? tryAgain : another}
            {retryFirst ? another : tryAgain}
          </div>
        </section>
        {retryError && (
          <p role="alert" className="text-sm text-pretty text-status-failed">
            {retryError}
          </p>
        )}
      </div>
    </VodHero>
  );
}
