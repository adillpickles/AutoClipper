"use client";

// `/how-it-works` interactive walkthrough (#354): walks one finished analysis through Windows,
// Signals, Scores and Top 10 using the normal API client (`web/src/lib/api/`), followed by the
// plain-English math and frozen dataset v1 validation results.

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button, ButtonLink, FOCUS_RING } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { ExternalLinkIcon, TimelineIcon } from "@/components/ui/icons";
import { Notice } from "@/components/ui/notice";
import { PageHeader } from "@/components/ui/page-header";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { Skeleton } from "@/components/ui/skeleton";
import { getApiClient, requestErrorMessage } from "@/lib/api/client";
import type { AnalysisResult, Candidate, JobSummary } from "@/lib/api/types";
import {
  analysisRange,
  formatSpan,
  formatTime,
  rankedRange,
} from "@/lib/format";
import {
  buildTopTenWalkthrough,
  buildWindowStrip,
  candidateResultsHref,
  computeActivityScores,
  scorerDisplayInfo,
  summarizeSignals,
  walkthroughSpan,
  type WalkthroughScope,
} from "@/lib/how-it-works";
import { PIPELINE_CONSTANTS } from "@/lib/how-it-works-data";
import { reasonFor, titleFor } from "@/lib/reason";
import {
  SCORE_TEXT,
  clipContextOf,
  displayScores,
  gradeTone,
  gradesFor,
  scoreTone,
} from "@/lib/score";

import {
  ExperimentResultsSection,
  LogregFeaturesChart,
  MathSection,
} from "./math-and-results";
import {
  CandidateSourceBadge,
  ScoreCurveChart,
  SignalsCurveChart,
  TopTenCurveChart,
  ZoomedWindowStrip,
} from "./stream-charts";

type JobsLoad =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; jobs: JobSummary[] };

type ResultLoad =
  | { kind: "ready"; jobId: string; result: AnalysisResult }
  | { kind: "error"; jobId: string; message: string }
  | null;

function jobOptionLabel(job: JobSummary): string {
  const channel = job.broadcaster_display_name ?? "Stream";
  const rawTitle = (job.title ?? `VOD ${job.video_id}`).trim();
  const title = rawTitle.length > 42 ? `${rawTitle.slice(0, 41)}…` : rawTitle;
  const range = analysisRange(job.options, job.duration_s);
  const tail = range ? range : job.duration_s ? formatSpan(job.duration_s) : "";
  return tail ? `${channel} · ${title} (${tail})` : `${channel} · ${title}`;
}

export function HowItWorksSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-6">
      <span className="sr-only">Loading walkthrough…</span>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-7 w-64" />
        <Skeleton className="h-4 w-full max-w-xl" />
      </div>
      <Skeleton className="h-16 w-full rounded-large" />
      <Skeleton className="h-56 w-full rounded-large" />
      <Skeleton className="h-64 w-full rounded-large" />
    </div>
  );
}

/** Step pill badge ("Step 1", "Step 2", ...). */
function StepLabel({ step, title }: { step: number; title: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Badge tone="accent" mono>
        Step {step}
      </Badge>
      <span>{title}</span>
    </span>
  );
}

/** Exact pipeline readout for one chosen candidate inside Step 3. */
function FocusCandidateScoreCard({
  jobId,
  result,
  candidate,
}: {
  jobId: string;
  result: AnalysisResult;
  candidate: Candidate;
}) {
  const context = useMemo(() => clipContextOf(result), [result]);
  const displayScore = useMemo(
    () =>
      displayScores([candidate], context).get(candidate.candidate_id) ?? null,
    [candidate, context],
  );
  const grades = useMemo(
    () => gradesFor(candidate, context),
    [candidate, context],
  );
  const title = titleFor(candidate);
  const reason = reasonFor(candidate, context);

  return (
    <div className="rounded-card border border-border-subtle bg-surface-canvas p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="solid-accent" mono>
              #{candidate.rank}
            </Badge>
            <h4 className="truncate text-sm font-semibold text-ink-primary">
              {title}
            </h4>
            <span className="text-2xs text-ink-tertiary tabular-nums">
              {formatTime(candidate.start_s)}–{formatTime(candidate.end_s)} (
              {Math.round(candidate.end_s - candidate.start_s)} s)
            </span>
          </div>
          <p className="mt-1 text-xs text-ink-secondary">{reason}</p>
        </div>
        <ButtonLink
          href={candidateResultsHref(jobId, candidate.candidate_id)}
          variant="secondary"
          size="sm"
        >
          Open clip
          <ExternalLinkIcon className="size-3.5" />
        </ButtonLink>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-control bg-surface-panel px-2.5 py-2">
          <dt className="text-2xs text-ink-tertiary">Pipeline rank score</dt>
          <dd className="mt-0.5 text-sm font-semibold text-ink-primary tabular-nums">
            {candidate.score.toFixed(2)}
          </dd>
        </div>
        <div className="rounded-control bg-surface-panel px-2.5 py-2">
          <dt className="text-2xs text-ink-tertiary">Peak chat z</dt>
          <dd className="mt-0.5 text-sm font-semibold text-signal tabular-nums">
            {candidate.signal_strength?.chat_z != null
              ? `z = ${candidate.signal_strength.chat_z.toFixed(2)}`
              : "—"}
          </dd>
        </div>
        <div className="rounded-control bg-surface-panel px-2.5 py-2">
          <dt className="text-2xs text-ink-tertiary">Peak audio z</dt>
          <dd className="mt-0.5 text-sm font-semibold text-ink-primary tabular-nums">
            {candidate.signal_strength?.audio_z != null
              ? `z = ${candidate.signal_strength.audio_z.toFixed(2)}`
              : "—"}
          </dd>
        </div>
        <div className="rounded-control bg-surface-panel px-2.5 py-2">
          <dt className="text-2xs text-ink-tertiary">Display score (0–100)</dt>
          <dd
            className={`mt-0.5 text-sm font-semibold tabular-nums ${
              displayScore !== null
                ? SCORE_TEXT[scoreTone(displayScore)]
                : "text-ink-tertiary"
            }`}
          >
            {displayScore !== null ? displayScore : "—"}
          </dd>
        </div>
      </dl>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {grades.map((g) => (
          <span
            key={g.family}
            title={g.reason}
            className="inline-flex items-center gap-1.5 rounded-pill bg-surface-panel px-2.5 py-1 text-2xs text-ink-secondary"
          >
            <span>{g.label}</span>
            <strong
              className={`font-semibold ${SCORE_TEXT[gradeTone(g.grade)]}`}
            >
              {g.grade}
            </strong>
          </span>
        ))}
        <span className="text-2xs text-ink-tertiary">
          Rank comes from the window scorer; grades &amp; 0–100 display score
          summarize signals on a fixed scale.
        </span>
      </div>
    </div>
  );
}

/** The four visual walkthrough steps for one loaded `AnalysisResult`. */
function StreamWalkthrough({
  jobId,
  jobSummary,
  result,
}: {
  jobId: string;
  jobSummary: JobSummary | null;
  result: AnalysisResult;
}) {
  const [scope, setScope] = useState<WalkthroughScope>("range");
  const topWalkthrough = useMemo(
    () => buildTopTenWalkthrough(result),
    [result],
  );
  const [focusId, setFocusId] = useState<string | null>(
    topWalkthrough.top10[0]?.candidate_id ?? null,
  );

  // Keep focus aligned when switching to another analysis.
  const activeFocus = useMemo(() => {
    if (topWalkthrough.top10.length === 0) return null;
    return (
      topWalkthrough.top10.find((c) => c.candidate_id === focusId) ??
      topWalkthrough.top10[0]
    );
  }, [topWalkthrough.top10, focusId]);

  const { span, rangeWindow, durationS } = useMemo(
    () => walkthroughSpan(result, scope),
    [result, scope],
  );
  const strip = useMemo(
    () => buildWindowStrip(result, activeFocus),
    [result, activeFocus],
  );
  const signalStats = useMemo(
    () => summarizeSignals(result, span),
    [result, span],
  );
  const scoreCurve = useMemo(
    () => computeActivityScores(result.activity, durationS, span),
    [result.activity, durationS, span],
  );
  const scorerInfo = useMemo(
    () => scorerDisplayInfo(result.scorer),
    [result.scorer],
  );
  const context = useMemo(() => clipContextOf(result), [result]);
  const clipDisplayScores = useMemo(
    () => displayScores(topWalkthrough.top10, context),
    [topWalkthrough.top10, context],
  );
  const analyzedRangeLabel = useMemo(
    () =>
      analysisRange(
        rankedRange(result, jobSummary?.options),
        result.vod.duration_s,
      ),
    [result, jobSummary?.options],
  );

  return (
    <div id="walkthrough" className="flex scroll-mt-16 flex-col gap-5">
      {/* Stream metadata bar & range toggle */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border-subtle bg-surface-panel px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ink-secondary">
          <span className="font-semibold text-ink-primary">
            {result.vod.broadcaster_display_name}
          </span>
          <span className="truncate text-ink-secondary">
            {result.vod.title}
          </span>
          <span className="text-ink-tertiary tabular-nums">
            {formatSpan(result.vod.duration_s)}
          </span>
          {analyzedRangeLabel && (
            <Badge tone="accent" mono>
              Analyzed {analyzedRangeLabel}
            </Badge>
          )}
          <Badge tone="neutral">Scorer: {scorerInfo.label}</Badge>
          {typeof result.n_chat_messages === "number" && (
            <span className="text-2xs text-ink-tertiary tabular-nums">
              {result.n_chat_messages.toLocaleString("en-US")} chat messages
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {rangeWindow !== null && (
            <SegmentedToggle
              label="Chart span"
              size="sm"
              value={scope}
              onChange={setScope}
              options={[
                { value: "range", label: "Analyzed range" },
                { value: "whole", label: "Whole stream" },
              ]}
            />
          )}
          <ButtonLink
            href={`/jobs/${encodeURIComponent(jobId)}/results`}
            variant="secondary"
            size="sm"
          >
            Open results
            <ExternalLinkIcon className="size-3.5" />
          </ButtonLink>
        </div>
      </div>

      {result.warnings.length > 0 && (
        <Notice tone="signal" title="Notes on this stream's inputs">
          <ul className="mt-1 flex flex-col gap-0.5 text-xs text-ink-secondary">
            {result.warnings.map((w) => (
              <li key={`${w.code}-${w.message}`}>{w.message}</li>
            ))}
          </ul>
        </Notice>
      )}

      {/* Step 1: Windows */}
      <Card
        as="section"
        tone="panel"
        padding="lg"
        aria-labelledby="step-1-heading"
      >
        <CardHeader
          id="step-1-heading"
          title={
            <StepLabel step={1} title="Cut the stream into 10-second windows" />
          }
          description={`AutoClipper divides the stream into non-overlapping ${PIPELINE_CONSTANTS.windowS}-second windows (dropping a final sliver under ${PIPELINE_CONSTANTS.minTailWindowS} s). That turns this ${analyzedRangeLabel ? "analyzed stretch" : "stream"} into ${strip.totalWindows.toLocaleString("en-US")} uniform rows to measure and score.`}
        />
        <div className="mt-4">
          <ZoomedWindowStrip
            strip={strip}
            top10={topWalkthrough.top10}
            focusCandidate={activeFocus}
            onSelectCandidate={setFocusId}
          />
        </div>
      </Card>

      {/* Step 2: Signals */}
      <Card
        as="section"
        tone="panel"
        padding="lg"
        aria-labelledby="step-2-heading"
      >
        <CardHeader
          id="step-2-heading"
          title={
            <StepLabel
              step={2}
              title="Measure chat speed, loudness and viewer clips"
            />
          }
          description="For every window we compute chat features (message rate, unique chatters, laugh/hype/shock reactions) and audio energy (peak RMS loudness, dynamics, silence). Viewer clips from Twitch are marked with violet diamonds — they train and evaluate models, and merge in product mode, but never leak into discovery."
        />
        <div className="mt-4">
          <SignalsCurveChart
            result={result}
            span={span}
            rangeWindow={rangeWindow}
            stats={signalStats}
          />
        </div>
      </Card>

      {/* Step 3: Scores */}
      <Card
        as="section"
        tone="panel"
        padding="lg"
        aria-labelledby="step-3-heading"
      >
        <CardHeader
          id="step-3-heading"
          title={
            <StepLabel
              step={3}
              title="Score each window: baseline today, trained models next"
            />
          }
          description={scorerInfo.detail}
        />

        <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-2">
          {/* Today: chat_loudness + #192 ranking rules */}
          <div className="flex min-w-0 flex-col gap-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink-primary">
                Today in the app: chat + loudness z-scores
              </h3>
              <Badge tone="signal">Active scorer</Badge>
            </div>

            <div className="rounded-control border border-border-subtle bg-surface-canvas px-3.5 py-3">
              <p className="font-mono text-sm font-semibold text-ink-primary tabular-nums">
                score(t) = z(chat_msg_rate) + z(audio_rms_max)
              </p>
              <p className="mt-1 text-2xs leading-relaxed text-ink-secondary">
                Each signal is z-scored against the stream&apos;s own mean and
                standard deviation, so a huge channel and a quiet channel sit on
                the same scale. If one signal is missing or Twitch-muted, its
                term counts as 0.
              </p>
            </div>

            <div className="rounded-control bg-surface-canvas px-3.5 py-3">
              <p className="text-xs font-semibold text-ink-primary">
                Ranking rules applied before peak picking (#192)
              </p>
              <p className="mt-0.5 text-2xs text-ink-secondary">
                Each matching rule halves (×
                {PIPELINE_CONSTANTS.downweightFactor}) a window&apos;s height
                above the stream median — compounding, never dropping a real
                moment:
              </p>
              <ul className="mt-2 flex flex-col gap-1 text-2xs text-ink-secondary">
                <li>
                  • <strong className="text-ink-primary">Stream edges:</strong>{" "}
                  first and last {PIPELINE_CONSTANTS.edgeIntroOutroS / 60}{" "}
                  minutes ({PIPELINE_CONSTANTS.edgeIntroOutroS} s) of the stream
                  or analyzed range.
                </li>
                <li>
                  • <strong className="text-ink-primary">Silent audio:</strong>{" "}
                  ≥ {Math.round(PIPELINE_CONSTANTS.silenceFracMin * 100)}%
                  silent frames (often muted music).
                </li>
                <li>
                  •{" "}
                  <strong className="text-ink-primary">
                    Intro/outro greetings:
                  </strong>{" "}
                  ≥{" "}
                  {Math.round(
                    PIPELINE_CONSTANTS.greetingParticipationMin * 100,
                  )}
                  % &ldquo;hi&rdquo;/&ldquo;bye&rdquo; messages during the first
                  or last 3 minutes.
                </li>
              </ul>
            </div>

            <ScoreCurveChart
              curve={scoreCurve}
              span={span}
              focusCandidate={activeFocus}
            />
          </div>

          {/* What's next: trained models (logreg, LightGBM) */}
          <div className="flex min-w-0 flex-col gap-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink-primary">
                What&apos;s next: learned weights from viewer clips
              </h3>
              <Badge tone="accent">exp-005 &amp; #43</Badge>
            </div>
            <p className="text-xs leading-relaxed text-ink-secondary">
              Instead of weighting raw chat speed and loudness 1:1, trained
              models learn weights across all{" "}
              <strong className="font-medium text-ink-primary">
                39 chat and audio features
              </strong>{" "}
              from viewer clips weighted by relative views. Logistic regression
              (<code className="text-ink-primary">exp-005</code>) already shows
              what chat <em>says</em> — especially laugh and hype waves — pulls
              strongly positive;{" "}
              <strong className="text-ink-primary">LightGBM (#43)</strong> can
              also learn interactions like &ldquo;loud <em>and</em> chat
              laughing&rdquo;.
            </p>
            <LogregFeaturesChart />
          </div>
        </div>

        {activeFocus && (
          <div className="mt-5">
            <FocusCandidateScoreCard
              jobId={jobId}
              result={result}
              candidate={activeFocus}
            />
          </div>
        )}
      </Card>

      {/* Step 4: Top 10 */}
      <Card
        as="section"
        tone="panel"
        padding="lg"
        aria-labelledby="step-4-heading"
      >
        <CardHeader
          id="step-4-heading"
          title={
            <StepLabel step={4} title="Peaks → candidates → Top 10 clips" />
          }
          description={`Smooth window scores over ${PIPELINE_CONSTANTS.smoothWindows} windows, pick local peaks at least ${PIPELINE_CONSTANTS.minGapS} s apart, expand each into a ${PIPELINE_CONSTANTS.defaultMinLenS}–${PIPELINE_CONSTANTS.defaultMaxLenS} s clip (starting ${PIPELINE_CONSTANTS.preS} s before the peak, snapped to speech pauses), and rank the Top ${PIPELINE_CONSTANTS.topK}. Click any clip to open it in Results.`}
        />

        {/* Pipeline reduction summary pills */}
        <div className="mt-4 flex flex-wrap items-center gap-2 text-2xs">
          <Badge tone="neutral" mono>
            {strip.totalWindows.toLocaleString("en-US")} windows
          </Badge>
          <span aria-hidden="true" className="text-ink-tertiary">
            →
          </span>
          {scoreCurve && (
            <>
              <Badge tone="neutral" mono>
                {scoreCurve.keptPeakCount} spaced peaks
              </Badge>
              <span aria-hidden="true" className="text-ink-tertiary">
                →
              </span>
            </>
          )}
          <Badge tone="neutral" mono>
            {topWalkthrough.totalCandidates} candidates
          </Badge>
          <span aria-hidden="true" className="text-ink-tertiary">
            →
          </span>
          <Badge tone="accent" mono>
            Top {topWalkthrough.top10.length} clips
          </Badge>
          {topWalkthrough.minLenS !== null &&
            topWalkthrough.maxLenS !== null && (
              <span className="ml-1 text-ink-tertiary tabular-nums">
                Clip lengths: {Math.round(topWalkthrough.minLenS)}–
                {Math.round(topWalkthrough.maxLenS)} s
              </span>
            )}
        </div>

        <div className="mt-4">
          <TopTenCurveChart
            jobId={jobId}
            result={result}
            span={span}
            rangeWindow={rangeWindow}
            top10={topWalkthrough.top10}
            otherCandidates={topWalkthrough.otherCandidates}
            focusCandidateId={activeFocus?.candidate_id ?? null}
            onFocusCandidate={setFocusId}
          />
        </div>

        {/* Clickable Top 10 list */}
        {topWalkthrough.top10.length > 0 ? (
          <ol
            aria-label="Top ranked clips from this analysis"
            className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            {topWalkthrough.top10.map((candidate) => {
              const title = titleFor(candidate);
              const score =
                clipDisplayScores.get(candidate.candidate_id) ?? null;
              const isFocus =
                activeFocus?.candidate_id === candidate.candidate_id;
              return (
                <li key={candidate.candidate_id}>
                  <Link
                    href={candidateResultsHref(jobId, candidate.candidate_id)}
                    onMouseEnter={() => setFocusId(candidate.candidate_id)}
                    onFocus={() => setFocusId(candidate.candidate_id)}
                    data-testid={`top10-card-${candidate.rank}`}
                    className={`flex items-center justify-between gap-3 rounded-card border px-3 py-2.5 transition-colors ${
                      isFocus
                        ? "border-accent-border bg-accent-soft/45"
                        : "border-border-subtle bg-surface-canvas hover:border-border-strong hover:bg-surface-control"
                    } ${FOCUS_RING}`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-pill bg-accent text-2xs font-bold text-accent-ink tabular-nums">
                        {candidate.rank}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-ink-primary">
                          {title}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-ink-tertiary tabular-nums">
                          <span>
                            {formatTime(candidate.start_s)}–
                            {formatTime(candidate.end_s)} (
                            {Math.round(candidate.end_s - candidate.start_s)} s)
                          </span>
                          <span>·</span>
                          <span>z-sum {candidate.score.toFixed(2)}</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <CandidateSourceBadge source={candidate.source} />
                      {score !== null && (
                        <span
                          className={`text-2xs font-semibold tabular-nums ${SCORE_TEXT[scoreTone(score)]}`}
                        >
                          Score {score}
                        </span>
                      )}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="mt-4 text-sm text-ink-tertiary">
            No moments cleared the candidate thresholds in this analysis.
          </p>
        )}
      </Card>
    </div>
  );
}

// --- Main page view -----------------------------------------------------------------------------

export function HowItWorksView() {
  const searchParams = useSearchParams();
  const requestedJobId = searchParams.get("job");

  const [jobsLoad, setJobsLoad] = useState<JobsLoad>({ kind: "loading" });
  const [selectedJobId, setSelectedJobId] = useState<string | null>(
    requestedJobId,
  );
  const [resultLoad, setResultLoad] = useState<ResultLoad>(null);
  const [attempt, setAttempt] = useState(0);

  function retry() {
    setJobsLoad({ kind: "loading" });
    setResultLoad(null);
    setAttempt((n) => n + 1);
  }

  // Load finished analyses through the standard API client (live backend, mock, or sample mode).
  useEffect(() => {
    let cancelled = false;
    getApiClient()
      .listJobs({ state: "done", limit: 25 })
      .then((response) => {
        if (cancelled) return;
        const available = response.items.filter((j) => j.result_available);
        setJobsLoad({ kind: "ready", jobs: available });
        setSelectedJobId((current) => {
          if (current && available.some((j) => j.job_id === current)) {
            return current;
          }
          if (
            requestedJobId &&
            available.some((j) => j.job_id === requestedJobId)
          ) {
            return requestedJobId;
          }
          return available[0]?.job_id ?? null;
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setJobsLoad({
          kind: "error",
          message: requestErrorMessage(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, requestedJobId]);

  // Fetch the selected analysis result whenever selection changes.
  useEffect(() => {
    if (!selectedJobId) return;
    let cancelled = false;
    getApiClient()
      .getResult(selectedJobId)
      .then((result) => {
        if (cancelled) return;
        setResultLoad({ kind: "ready", jobId: selectedJobId, result });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setResultLoad({
          kind: "error",
          jobId: selectedJobId,
          message: requestErrorMessage(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [selectedJobId, attempt]);

  const finishedJobs = jobsLoad.kind === "ready" ? jobsLoad.jobs : [];
  const selectedSummary =
    finishedJobs.find((j) => j.job_id === selectedJobId) ?? null;
  const activeResult =
    selectedJobId && resultLoad && resultLoad.jobId === selectedJobId
      ? resultLoad
      : null;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        title="How AutoClipper finds moments"
        description="Walk one finished analysis from 10-second windows and chat/audio z-scores to the top 10 clips, then see the math and dataset v1 validation numbers."
        actions={
          <nav
            aria-label="On this page"
            className="flex flex-wrap items-center gap-1.5"
          >
            <a
              href="#walkthrough"
              className={`rounded-pill bg-surface-control px-3 py-1.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-elevated hover:text-ink-primary ${FOCUS_RING}`}
            >
              4 steps
            </a>
            <a
              href="#the-math"
              className={`rounded-pill bg-surface-control px-3 py-1.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-elevated hover:text-ink-primary ${FOCUS_RING}`}
            >
              The math
            </a>
            <a
              href="#results"
              className={`rounded-pill bg-surface-control px-3 py-1.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-elevated hover:text-ink-primary ${FOCUS_RING}`}
            >
              Results
            </a>
          </nav>
        }
      />

      {/* Stream picker + live walkthrough */}
      {jobsLoad.kind === "loading" && <HowItWorksSkeleton />}

      {jobsLoad.kind === "error" && (
        <Card tone="panel" padding="md">
          <ErrorState
            title="Could not load analyses"
            message={jobsLoad.message}
            primaryAction={
              <Button variant="secondary" onClick={retry}>
                Try again
              </Button>
            }
          />
        </Card>
      )}

      {jobsLoad.kind === "ready" && finishedJobs.length === 0 && (
        <Card
          id="walkthrough"
          tone="panel"
          padding="md"
          className="scroll-mt-16"
        >
          <EmptyState
            icon={<TimelineIcon />}
            title="No finished analysis yet"
            description="Analyze a Twitch VOD (or run a quick mock analysis) to walk through its real 10-second windows, activity curve, window scores and top 10 clips here. The math and dataset v1 validation results below are always available."
            action={
              <ButtonLink href="/" variant="primary">
                Analyze a VOD
              </ButtonLink>
            }
            secondaryAction={
              <ButtonLink href="/library" variant="secondary">
                Open Library
              </ButtonLink>
            }
          />
        </Card>
      )}

      {jobsLoad.kind === "ready" && finishedJobs.length > 0 && (
        <div className="flex flex-col gap-5">
          {/* Analysis picker */}
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
            <label
              htmlFor="hiw-analysis-select"
              className="text-xs font-medium text-ink-secondary"
            >
              Finished analysis to explain ({finishedJobs.length} available)
            </label>
            <select
              id="hiw-analysis-select"
              value={selectedJobId ?? ""}
              onChange={(event) => setSelectedJobId(event.target.value)}
              className={`h-9 w-full max-w-full rounded-control border border-border-subtle bg-surface-control py-0 pr-8 pl-3 text-sm text-ink-primary sm:max-w-xl ${FOCUS_RING}`}
            >
              {finishedJobs.map((job) => (
                <option key={job.job_id} value={job.job_id}>
                  {jobOptionLabel(job)}
                </option>
              ))}
            </select>
          </div>

          {activeResult === null && (
            <div aria-busy="true" className="flex flex-col gap-4">
              <span className="sr-only">Loading analysis result…</span>
              <Skeleton className="h-14 w-full rounded-card" />
              <Skeleton className="h-56 w-full rounded-large" />
              <Skeleton className="h-56 w-full rounded-large" />
            </div>
          )}

          {activeResult?.kind === "error" && (
            <Card tone="panel" padding="md">
              <ErrorState
                title="Could not load this analysis"
                message={activeResult.message}
                primaryAction={
                  <Button variant="secondary" onClick={retry}>
                    Try again
                  </Button>
                }
              />
            </Card>
          )}

          {activeResult?.kind === "ready" && (
            <StreamWalkthrough
              jobId={activeResult.jobId}
              jobSummary={selectedSummary}
              result={activeResult.result}
            />
          )}
        </div>
      )}

      {/* Always visible: The math + Experiment results */}
      <MathSection />
      <ExperimentResultsSection />
    </div>
  );
}
