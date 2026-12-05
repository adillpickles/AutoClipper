"use client";

// `/how-it-works` interactive walkthrough (#354): walks one finished analysis through Windows,
// Signals, Scores and Top 10 using the normal API client (`web/src/lib/api/`), followed by the
// plain-English math and frozen dataset v1 validation results.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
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
import type {
  AnalysisResult,
  Candidate,
  JobListResponse,
  JobSummary,
} from "@/lib/api/types";
import { formatSpan, formatTime } from "@/lib/format";
import {
  buildSavedScoreCurve,
  buildTopTenWalkthrough,
  buildWindowStrip,
  candidateResultsHref,
  clipLengthLabel,
  formatRankScore,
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
  ConceptScoreIllustration,
  ScoreCurveChart,
  SignalsCurveChart,
  TopTenCurveChart,
  ZoomedWindowStrip,
} from "./stream-charts";

const JOBS_PAGE_SIZE = 25;
const MAX_AUTO_SKIP_PAGES = 5;

type JobsLoad =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      jobs: JobSummary[];
      unavailableSkipped: number;
      hasMore: boolean;
      nextCursor: string | null;
    };

async function fetchAvailableJobsPages(
  startCursor: string | null,
  existingIds: ReadonlySet<string>,
): Promise<{
  added: JobSummary[];
  unavailableSkipped: number;
  hasMore: boolean;
  nextCursor: string | null;
  pageError: string | null;
  firstPageError: string | null;
}> {
  const api = getApiClient();
  const seen = new Set(existingIds);
  const added: JobSummary[] = [];
  let unavailableSkipped = 0;
  let cursor = startCursor;
  let hasMore = false;
  let pagesFetched = 0;

  while (pagesFetched < MAX_AUTO_SKIP_PAGES) {
    let response: JobListResponse;
    try {
      response = await api.listJobs(
        cursor
          ? { state: "done", limit: JOBS_PAGE_SIZE, before: cursor }
          : { state: "done", limit: JOBS_PAGE_SIZE },
      );
    } catch (error: unknown) {
      const message = requestErrorMessage(error);
      if (pagesFetched === 0 && startCursor === null) {
        return {
          added,
          unavailableSkipped,
          hasMore: false,
          nextCursor: null,
          pageError: null,
          firstPageError: message,
        };
      }
      return {
        added,
        unavailableSkipped,
        hasMore: cursor !== null,
        nextCursor: cursor,
        pageError: message,
        firstPageError: null,
      };
    }
    pagesFetched += 1;
    for (const item of response.items) {
      if (!item.result_available) {
        unavailableSkipped += 1;
        continue;
      }
      if (!seen.has(item.job_id)) {
        seen.add(item.job_id);
        added.push(item);
      }
    }
    const nextCursor =
      response.has_more &&
      response.next_cursor !== null &&
      response.next_cursor !== cursor
        ? response.next_cursor
        : null;
    hasMore = nextCursor !== null;
    cursor = nextCursor;
    if (added.length > 0 || !hasMore) break;
  }

  return {
    added,
    unavailableSkipped,
    hasMore,
    nextCursor: cursor,
    pageError: null,
    firstPageError: null,
  };
}

type ResultLoad =
  | { kind: "ready"; jobId: string; result: AnalysisResult }
  | { kind: "error"; jobId: string; message: string }
  | null;

function jobOptionLabel(job: JobSummary): string {
  const channel = job.broadcaster_display_name ?? "Stream";
  const rawTitle = (job.title ?? `VOD ${job.video_id}`).trim();
  const title = rawTitle.length > 42 ? `${rawTitle.slice(0, 41)}…` : rawTitle;
  const start = job.options?.range_start_s ?? null;
  const end = job.options?.range_end_s ?? null;
  const hasRange = start !== null || end !== null;
  const rangeText = hasRange
    ? `${formatTime(start ?? 0)}–${end !== null ? formatTime(end) : job.duration_s ? formatTime(job.duration_s) : "end"}`
    : job.duration_s
      ? formatSpan(job.duration_s)
      : "";
  return rangeText
    ? `${channel} · ${title} (${rangeText})`
    : `${channel} · ${title}`;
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

/** Exact pipeline readout (or explicitly labelled estimate for older results) for one candidate. */
function FocusCandidateScoreCard({
  jobId,
  result,
  candidate,
  isMock,
}: {
  jobId: string;
  result: AnalysisResult;
  candidate: Candidate;
  isMock: boolean;
}) {
  const context = useMemo(() => clipContextOf(result), [result]);
  const hasServerScore = typeof candidate.display_score === "number";
  const hasServerGrades = candidate.grades !== undefined;
  const hasStrength = candidate.signal_strength != null;
  const displayScore = useMemo(
    () =>
      displayScores([candidate], context).get(candidate.candidate_id) ?? null,
    [candidate, context],
  );
  const grades = useMemo(
    () => gradesFor(candidate, context),
    [candidate, context],
  );
  const scoreIsEstimated = !hasServerScore && displayScore !== null;
  const gradesAreEstimated = !hasServerGrades && hasStrength;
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
            {isMock && <Badge tone="neutral">Fixture data</Badge>}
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
          <dt className="text-2xs text-ink-tertiary">Rank score</dt>
          <dd className="mt-0.5 text-sm font-semibold text-ink-primary tabular-nums">
            {formatRankScore(candidate.score)}
          </dd>
        </div>
        <div className="rounded-control bg-surface-panel px-2.5 py-2">
          <dt className="text-2xs text-ink-tertiary">Peak chat z</dt>
          <dd className="mt-0.5 text-sm font-semibold text-signal tabular-nums">
            {candidate.signal_strength?.chat_z != null
              ? `z = ${candidate.signal_strength.chat_z.toFixed(2)}`
              : "Unavailable"}
          </dd>
        </div>
        <div className="rounded-control bg-surface-panel px-2.5 py-2">
          <dt className="text-2xs text-ink-tertiary">Peak audio z</dt>
          <dd className="mt-0.5 text-sm font-semibold text-ink-primary tabular-nums">
            {candidate.signal_strength?.audio_z != null
              ? `z = ${candidate.signal_strength.audio_z.toFixed(2)}`
              : "Unavailable"}
          </dd>
        </div>
        <div className="rounded-control bg-surface-panel px-2.5 py-2">
          <dt className="text-2xs text-ink-tertiary">
            {scoreIsEstimated
              ? "Estimated display score"
              : "Display score (0–100)"}
          </dt>
          <dd
            className={`mt-0.5 text-sm font-semibold tabular-nums ${
              displayScore !== null
                ? SCORE_TEXT[scoreTone(displayScore)]
                : "text-ink-tertiary"
            }`}
          >
            {displayScore !== null ? displayScore : "Unavailable"}
          </dd>
        </div>
      </dl>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {hasServerGrades || hasStrength ? (
          grades.map((g) => (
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
          ))
        ) : (
          <span className="text-2xs text-ink-tertiary">
            Grades unavailable on this legacy result.
          </span>
        )}
        <span className="text-2xs text-ink-tertiary">
          {gradesAreEstimated
            ? "Estimated from saved signal_strength (re-analyze for pipeline grades). "
            : ""}
          Rank comes from the window scorer&apos;s rank score; display score and
          grades summarize signal strengths on a fixed scale.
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

  const activeFocus = useMemo(() => {
    if (topWalkthrough.top10.length === 0) return null;
    return (
      topWalkthrough.top10.find((c) => c.candidate_id === focusId) ??
      topWalkthrough.top10[0]
    );
  }, [topWalkthrough.top10, focusId]);

  const { span, rangeWindow, durationS } = useMemo(
    () => walkthroughSpan(result, scope, jobSummary?.options),
    [result, scope, jobSummary?.options],
  );
  const strip = useMemo(
    () => buildWindowStrip(result, activeFocus, 12, jobSummary?.options),
    [result, activeFocus, jobSummary?.options],
  );
  const signalStats = useMemo(
    () => summarizeSignals(result, span),
    [result, span],
  );
  const knownCandidateIds = useMemo(
    () => new Set(result.candidates.map((c) => c.candidate_id)),
    [result.candidates],
  );
  const savedScoreCurve = useMemo(
    () =>
      buildSavedScoreCurve(result.window_scores, durationS, knownCandidateIds),
    [result.window_scores, durationS, knownCandidateIds],
  );
  const scorerInfo = useMemo(
    () => scorerDisplayInfo(result.scorer, result.window_scores?.rules_applied),
    [result.scorer, result.window_scores?.rules_applied],
  );
  const clipLength = useMemo(
    () =>
      clipLengthLabel(jobSummary?.options?.clip_length, {
        isMock: scorerInfo.isMock,
      }),
    [jobSummary?.options?.clip_length, scorerInfo.isMock],
  );
  const mockRequestedRange =
    scorerInfo.isMock &&
    (jobSummary?.options?.range_start_s != null ||
      jobSummary?.options?.range_end_s != null);
  const context = useMemo(() => clipContextOf(result), [result]);
  const clipDisplayScores = useMemo(
    () => displayScores(topWalkthrough.top10, context),
    [topWalkthrough.top10, context],
  );
  const analyzedRangeLabel = rangeWindow
    ? `${formatTime(rangeWindow.startS)}–${formatTime(rangeWindow.endS)} (${formatSpan(rangeWindow.endS - rangeWindow.startS)})`
    : null;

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
              Ranked {analyzedRangeLabel}
            </Badge>
          )}
          <Badge tone={scorerInfo.badgeTone}>Scorer: {scorerInfo.label}</Badge>
          <Badge
            tone={scorerInfo.rulesState === "applied" ? "accent" : "neutral"}
          >
            {scorerInfo.rulesBadgeText}
          </Badge>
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

      {scorerInfo.isMock && (
        <Notice tone="info" title="Viewing browser mock fixture data">
          <p className="mt-0.5 text-xs text-ink-secondary">
            This stream is a synthetic mock fixture (
            <code className="text-ink-primary">scorer.kind: mock</code>) used to
            demonstrate the interface without a live backend. Numbers shown for
            this stream are fixture values, not real Twitch measurements.
            {mockRequestedRange
              ? " Mock jobs always return the full 36-window fixture and ignore requested time ranges and clip lengths."
              : ""}
          </p>
        </Notice>
      )}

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
          description={
            scorerInfo.isNoSignals
              ? "Normally AutoClipper divides the stream into non-overlapping 10-second windows (dropping a final sliver under 5 s). Neither chat nor audio was available for this run, so no windows were scored and Twitch viewer clips ranked alone."
              : `AutoClipper divides the VOD into non-overlapping ${PIPELINE_CONSTANTS.windowS}-second windows (dropping a final VOD tail under ${PIPELINE_CONSTANTS.minTailWindowS} s before filtering wholly inside any chosen range). ${strip.totalWindows !== null ? `This run scored ${strip.totalWindows.toLocaleString("en-US")} windows.` : ""}`
          }
        />
        <div className="mt-4">
          {scorerInfo.isNoSignals ? (
            <Notice tone="info" title="No windows scored (no_signals)">
              <p className="mt-0.5 text-xs text-ink-secondary">
                With both chat and audio missing, the pipeline skips window
                scoring and returns the VOD&apos;s merged viewer-clip moments in
                stream order.
              </p>
            </Notice>
          ) : (
            <ZoomedWindowStrip
              strip={strip}
              top10={topWalkthrough.top10}
              focusCandidate={activeFocus}
              onSelectCandidate={setFocusId}
            />
          )}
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
          description={
            signalStats.hasSourceViewerMoments
              ? "For every 10-second window we compute chat features (message rate, unique chatters, laugh/hype/shock reactions) and audio features (peak linear RMS loudness, dynamics, silence). The chart draws the saved downsampled timeline activity; violet diamonds mark merged Twitch viewer-clip moments across the stream, independent of which candidates were returned."
              : "For every 10-second window we compute chat features (message rate, unique chatters, laugh/hype/shock reactions) and audio features (peak linear RMS loudness, dynamics, silence). The chart draws the saved downsampled timeline activity; on this older result without saved viewer moments, violet diamonds fall back to ranked clip-backed candidates at their candidate spans."
          }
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
          actions={
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={scorerInfo.badgeTone}>{scorerInfo.badgeText}</Badge>
              <Badge
                tone={
                  scorerInfo.rulesState === "applied" ? "accent" : "neutral"
                }
              >
                {scorerInfo.rulesBadgeText}
              </Badge>
            </div>
          }
        />

        <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-2">
          {/* Left: selected run's curve + named explanation of the app default */}
          <div className="flex min-w-0 flex-col gap-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink-primary">
                App default ranking: chat + loudness z-scores
              </h3>
              <Badge tone="neutral">
                {scorerInfo.isDefaultComposite
                  ? "Used by this run"
                  : `This run: ${result.scorer.name}`}
              </Badge>
            </div>

            <div className="rounded-control border border-border-subtle bg-surface-canvas px-3.5 py-3">
              <p className="font-mono text-sm font-semibold text-ink-primary tabular-nums">
                score(t) = z(chat_msg_rate) + z(audio_rms_max)
              </p>
              <p className="mt-1 text-2xs leading-relaxed text-ink-secondary">
                Each signal is z-scored against the stream&apos;s own
                distribution. When one signal family is absent, the default
                degrades to <code className="text-ink-primary">chat_spike</code>{" "}
                (chat only) or{" "}
                <code className="text-ink-primary">loudness</code> (audio only);
                Twitch-muted windows count as 0 for audio. When neither signal
                arrives (<code className="text-ink-primary">no_signals</code>
                ), viewer clips return in stream order with rank score 0.
              </p>
            </div>

            <div className="rounded-control bg-surface-canvas px-3.5 py-3">
              <p className="text-xs font-semibold text-ink-primary">
                Configurable ranking rules before peak picking (#192)
              </p>
              <p className="mt-0.5 text-2xs leading-relaxed text-ink-secondary">
                Shipped defaults in{" "}
                <code className="text-ink-primary">configs/ranking.yaml</code>{" "}
                apply to the default heuristic ranking only (including when it
                degrades to a single family): each matching rule multiplies only
                a window&apos;s{" "}
                <strong className="text-ink-primary">
                  positive distance above the median of the ranked windows&apos;
                  raw scores
                </strong>{" "}
                by its factor (default ×{PIPELINE_CONSTANTS.downweightFactor},
                compounding). Windows at or below that median stay unchanged; no
                window is directly dropped, though a lowered window can lose its
                peak or Top 10 spot:
              </p>
              <ul className="mt-2 flex flex-col gap-1 text-2xs text-ink-secondary">
                <li>
                  • <strong className="text-ink-primary">Edge windows:</strong>{" "}
                  first and last {PIPELINE_CONSTANTS.edgeIntroOutroS / 60}{" "}
                  minutes ({PIPELINE_CONSTANTS.edgeIntroOutroS} s each) of the
                  VOD or ranked range — skipped if the ranked span is{" "}
                  {PIPELINE_CONSTANTS.edgeMinDurationS / 60} minutes or shorter.
                </li>
                <li>
                  •{" "}
                  <strong className="text-ink-primary">Digital silence:</strong>{" "}
                  ≥ {Math.round(PIPELINE_CONSTANTS.silenceFracMin * 100)}%
                  silent frames (often muted music),{" "}
                  <strong className="text-ink-primary">
                    excluding Twitch-reported muted segments
                  </strong>{" "}
                  (which already count audio as missing).
                </li>
                <li>
                  •{" "}
                  <strong className="text-ink-primary">
                    Edge greetings/farewells:
                  </strong>{" "}
                  ≥{" "}
                  {Math.round(
                    PIPELINE_CONSTANTS.greetingParticipationMin * 100,
                  )}
                  % whole-message greetings or farewells in edge windows. An{" "}
                  <code className="text-ink-primary">answer_spam</code> rule is
                  also configurable and ships{" "}
                  <strong className="text-ink-primary">off by default</strong>{" "}
                  (factor 1.0).
                </li>
              </ul>
            </div>

            {scorerInfo.isNoSignals ? (
              <Notice tone="info" title="No window score curve for no_signals">
                <p className="mt-0.5 text-xs text-ink-secondary">
                  Because neither chat nor audio arrived for this run, no
                  per-window scores or smoothed peaks were computed.
                </p>
              </Notice>
            ) : savedScoreCurve ? (
              <ScoreCurveChart
                curve={savedScoreCurve}
                span={span}
                rangeWindow={rangeWindow}
                focusCandidate={activeFocus}
              />
            ) : (
              <ConceptScoreIllustration />
            )}
          </div>

          {/* Right: trained models (logreg, LightGBM) */}
          <div className="flex min-w-0 flex-col gap-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink-primary">
                What&apos;s next: learned weights from viewer clips
              </h3>
              <Badge tone="accent">exp-005 &amp; #43</Badge>
            </div>
            <p className="text-xs leading-relaxed text-ink-secondary">
              Instead of weighting chat speed and loudness 1:1, trained models
              learn weights across all{" "}
              <strong className="font-medium text-ink-primary">
                39 chat and audio features
              </strong>{" "}
              from viewer clips weighted by relative views. In{" "}
              <code className="text-ink-primary">exp-005</code>, logistic
              regression assigned its largest non-collinear positive weights to
              laugh and hype reaction rates alongside audio dynamics;{" "}
              <strong className="text-ink-primary">LightGBM (#43)</strong> will
              test non-linear combinations on the same split.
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
              isMock={scorerInfo.isMock}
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
            <StepLabel
              step={4}
              title={
                scorerInfo.isNoSignals
                  ? "Viewer-clip moments in stream order"
                  : "Peaks → candidates → Top 10 clips"
              }
            />
          }
          description={
            scorerInfo.isNoSignals
              ? "With no chat or audio signals, merged Twitch viewer-clip moments become candidates directly in stream order (rank score 0). Click any clip to open it in Results."
              : `Smooth window rank scores with a centred ${savedScoreCurve?.smoothWindows ?? PIPELINE_CONSTANTS.smoothWindows}-window rolling mean (partial edge windows), find local maxima of the smoothed series (first window of any plateau), and snap each maximum to the highest raw rank score within its smoothing span (deduplicating into unique snapped peak windows). Non-max suppression orders snapped peak windows by raw rank score descending (ties go to the earlier window start) and drops any peak whose window starts within ${savedScoreCurve?.minGapS ?? PIPELINE_CONSTANTS.minGapS} s of an already-kept peak. Each kept peak expands ${PIPELINE_CONSTANTS.preS} s before the peak window and ${PIPELINE_CONSTANTS.postS} s past the last consecutive window staying at or above halfway from the median of the smoothed series to that peak window's smoothed score, clamped to ${clipLength.label} (with optional WAV speech-pause snapping up to 3 s). Standalone viewer-clip moments that do not overlap a discovered candidate enter separately, scored by their highest-scoring overlapping window.`
          }
        />

        {/* Real pipeline counts ONLY — never mix browser-estimated peak counts with API counts */}
        <div className="mt-4 flex flex-wrap items-center gap-2 text-2xs">
          {strip.totalWindows !== null && (
            <>
              <Badge tone="neutral" mono>
                {strip.totalWindows.toLocaleString("en-US")} ranked windows
              </Badge>
              <span aria-hidden="true" className="text-ink-tertiary">
                →
              </span>
            </>
          )}
          {savedScoreCurve !== null && (
            <>
              <Badge tone="neutral" mono>
                {savedScoreCurve.smoothedPeakCount} smoothed maxima
              </Badge>
              <span aria-hidden="true" className="text-ink-tertiary">
                →
              </span>
              <Badge tone="neutral" mono>
                {savedScoreCurve.snappedPeakCount} snapped peak windows
              </Badge>
              <span aria-hidden="true" className="text-ink-tertiary">
                →
              </span>
              <Badge tone="neutral" mono>
                {savedScoreCurve.keptPeakCount} kept peaks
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
          <span className="ml-1 text-ink-tertiary tabular-nums">
            Target length: {clipLength.label}
            {topWalkthrough.minLenS !== null && topWalkthrough.maxLenS !== null
              ? ` · returned ${Math.round(topWalkthrough.minLenS)}–${Math.round(topWalkthrough.maxLenS)} s`
              : ""}
          </span>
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
                          <span>
                            Rank score {formatRankScore(candidate.score)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <CandidateSourceBadge source={candidate.source} />
                      {score !== null && (
                        <span
                          className={`text-2xs font-semibold tabular-nums ${SCORE_TEXT[scoreTone(score)]}`}
                        >
                          {typeof candidate.display_score === "number"
                            ? `Display ${score}`
                            : `Est. ${score}`}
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
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedJobId = searchParams.get("job")?.trim() || null;

  const [jobsLoad, setJobsLoad] = useState<JobsLoad>({ kind: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [userPickedJobId, setUserPickedJobId] = useState<string | null>(null);
  const [lastRequestedJobId, setLastRequestedJobId] = useState<string | null>(
    requestedJobId,
  );
  const [extraSummary, setExtraSummary] = useState<JobSummary | null>(null);
  const [resultLoad, setResultLoad] = useState<ResultLoad>(null);
  const [attempt, setAttempt] = useState(0);

  // Honor query-only navigation (?job=...) immediately during render (React recommended pattern).
  if (requestedJobId !== lastRequestedJobId) {
    setLastRequestedJobId(requestedJobId);
    setUserPickedJobId(requestedJobId);
  }

  function retry() {
    setJobsLoad({ kind: "loading" });
    setLoadMoreError(null);
    setResultLoad(null);
    setAttempt((n) => n + 1);
  }

  function selectJob(jobId: string) {
    setUserPickedJobId(jobId);
    router.replace(`/how-it-works?job=${encodeURIComponent(jobId)}`, {
      scroll: false,
    });
  }

  // Load finished analyses through the standard API client (live backend, mock, or sample mode),
  // automatically skipping pages that hold only done jobs without saved result files.
  useEffect(() => {
    let cancelled = false;
    fetchAvailableJobsPages(null, new Set()).then((page) => {
      if (cancelled) return;
      if (page.firstPageError !== null) {
        setJobsLoad({ kind: "error", message: page.firstPageError });
        return;
      }
      setJobsLoad({
        kind: "ready",
        jobs: page.added,
        unavailableSkipped: page.unavailableSkipped,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      });
      setLoadMoreError(page.pageError);
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const finishedJobs = useMemo(
    () => (jobsLoad.kind === "ready" ? jobsLoad.jobs : []),
    [jobsLoad],
  );

  // Resolve the active job ID: user/query selection wins (even if outside the first page of 25),
  // otherwise default to the newest finished job.
  const selectedJobId =
    userPickedJobId ?? requestedJobId ?? finishedJobs[0]?.job_id ?? null;

  // If a deep-linked ?job= is not in the loaded page, fetch its summary via POST /jobs/status so
  // options (like clip_length or legacy range) and the picker label are still available.
  const inLoadedPage =
    selectedJobId !== null &&
    finishedJobs.some((j) => j.job_id === selectedJobId);
  useEffect(() => {
    if (!selectedJobId || inLoadedPage) return;
    let cancelled = false;
    getApiClient()
      .getJobStatuses([selectedJobId])
      .then((items) => {
        if (cancelled) return;
        const found = items.find((j) => j.job_id === selectedJobId) ?? null;
        setExtraSummary(found);
      })
      .catch(() => {
        // Optional metadata enrichment; getResult below still loads the full analysis.
      });
    return () => {
      cancelled = true;
    };
  }, [selectedJobId, inLoadedPage, attempt]);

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

  async function loadMoreJobs() {
    if (
      jobsLoad.kind !== "ready" ||
      !jobsLoad.hasMore ||
      !jobsLoad.nextCursor ||
      loadingMore
    ) {
      return;
    }
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const existingIds = new Set(jobsLoad.jobs.map((j) => j.job_id));
      const page = await fetchAvailableJobsPages(
        jobsLoad.nextCursor,
        existingIds,
      );
      setJobsLoad((current) => {
        if (current.kind !== "ready") return current;
        const seen = new Set(current.jobs.map((j) => j.job_id));
        const newlyAdded = page.added.filter((j) => !seen.has(j.job_id));
        return {
          kind: "ready",
          jobs: [...current.jobs, ...newlyAdded],
          unavailableSkipped:
            current.unavailableSkipped + page.unavailableSkipped,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        };
      });
      setLoadMoreError(page.pageError);
    } finally {
      setLoadingMore(false);
    }
  }

  const activeResult =
    selectedJobId && resultLoad && resultLoad.jobId === selectedJobId
      ? resultLoad
      : null;

  const pickerJobs = useMemo(() => {
    if (!selectedJobId || inLoadedPage) return finishedJobs;
    if (extraSummary && extraSummary.job_id === selectedJobId) {
      return [extraSummary, ...finishedJobs];
    }
    return finishedJobs;
  }, [finishedJobs, selectedJobId, inLoadedPage, extraSummary]);

  const selectedSummary =
    pickerJobs.find((j) => j.job_id === selectedJobId) ?? null;

  const hasMorePages = jobsLoad.kind === "ready" && jobsLoad.hasMore;
  const unavailableSkipped =
    jobsLoad.kind === "ready" ? jobsLoad.unavailableSkipped : 0;
  const hasAnyStream = pickerJobs.length > 0 || selectedJobId !== null;
  const showEmptyState =
    jobsLoad.kind === "ready" &&
    !hasAnyStream &&
    !hasMorePages &&
    loadMoreError === null;
  const showPendingPagesState =
    jobsLoad.kind === "ready" &&
    !hasAnyStream &&
    (hasMorePages || loadMoreError !== null);

  const pickerSummaryLabel = (() => {
    const parts = [
      `${pickerJobs.length} available loaded`,
      ...(unavailableSkipped > 0
        ? [`${unavailableSkipped} without saved results skipped`]
        : []),
      ...(hasMorePages ? ["more pages exist"] : []),
    ];
    return `Finished analysis to explain (${parts.join(" · ")})`;
  })();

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
      {jobsLoad.kind === "loading" && !requestedJobId && <HowItWorksSkeleton />}

      {jobsLoad.kind === "error" && !requestedJobId && (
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

      {showEmptyState && (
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

      {showPendingPagesState && (
        <Card
          id="walkthrough"
          tone="panel"
          padding="md"
          className="flex scroll-mt-16 flex-col gap-3"
        >
          <p className="text-sm text-ink-secondary">
            None of the loaded finished jobs have saved result files yet
            {unavailableSkipped > 0
              ? ` (${unavailableSkipped} without saved results skipped)`
              : ""}
            . More finished analyses exist on older pages.
          </p>
          {loadMoreError && (
            <div
              role="alert"
              className="border-status-error/40 text-status-error flex flex-wrap items-center justify-between gap-2 rounded-control border bg-surface-canvas px-3 py-2 text-xs"
            >
              <span>Could not load more analyses: {loadMoreError}</span>
              <Button
                variant="secondary"
                size="sm"
                disabled={loadingMore}
                onClick={() => void loadMoreJobs()}
              >
                Retry
              </Button>
            </div>
          )}
          {hasMorePages && (
            <div>
              <Button
                variant="secondary"
                size="sm"
                disabled={loadingMore}
                onClick={() => void loadMoreJobs()}
              >
                {loadingMore ? "Loading…" : "Load more"}
              </Button>
            </div>
          )}
        </Card>
      )}

      {hasAnyStream && (
        <div className="flex flex-col gap-5">
          {/* Analysis picker + cursor pagination */}
          {(pickerJobs.length > 0 || hasMorePages || loadMoreError) && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <label
                  htmlFor="hiw-analysis-select"
                  className="text-xs font-medium text-ink-secondary"
                >
                  {pickerSummaryLabel}
                </label>
                <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
                  {pickerJobs.length > 0 && (
                    <select
                      id="hiw-analysis-select"
                      value={selectedJobId ?? ""}
                      onChange={(event) => selectJob(event.target.value)}
                      className={`h-9 w-full max-w-full rounded-control border border-border-subtle bg-surface-control py-0 pr-8 pl-3 text-sm text-ink-primary sm:w-auto sm:max-w-xl ${FOCUS_RING}`}
                    >
                      {pickerJobs.map((job) => (
                        <option key={job.job_id} value={job.job_id}>
                          {jobOptionLabel(job)}
                        </option>
                      ))}
                      {selectedJobId &&
                        !pickerJobs.some((j) => j.job_id === selectedJobId) && (
                          <option value={selectedJobId}>
                            Selected analysis ({selectedJobId})
                          </option>
                        )}
                    </select>
                  )}
                  {hasMorePages && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={loadingMore}
                      onClick={() => void loadMoreJobs()}
                    >
                      {loadingMore ? "Loading…" : "Load more"}
                    </Button>
                  )}
                </div>
              </div>
              {loadMoreError && (
                <div
                  role="alert"
                  className="border-status-error/40 text-status-error flex flex-wrap items-center justify-between gap-2 rounded-control border bg-surface-canvas px-3 py-2 text-xs"
                >
                  <span>Could not load more analyses: {loadMoreError}</span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={loadingMore}
                    onClick={() => void loadMoreJobs()}
                  >
                    Retry
                  </Button>
                </div>
              )}
            </div>
          )}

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
              key={activeResult.jobId}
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
