"use client";

// The results page (#30, overhauled in #264, reworked in #308). While the analysis is queued or
// running it shows its progress; once it's done, a header with the VOD (its one title, a big
// thumbnail and Re-analyze), then the top 10 clips across the page's width as a grid, a list or
// the stream timeline, with a pop-up per clip (`?clip=<candidate_id>`, one history entry, so
// Back closes it). `/jobs/<job_id>` redirects here (next.config.ts).

import { useParams, usePathname, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { LazyView } from "@/components/lazy-view";
import { ReanalyzeDialog, useReanalyze } from "@/components/reanalyze-action";
import { ClipDialog } from "@/components/results/clip-dialog";
import { ClipThumb } from "@/components/results/clip-frames";
import { ClipGrid, ClipGridSkeleton } from "@/components/results/clip-grid";
import { ClipRow } from "@/components/results/clip-row";
import {
  ResultsBackLink,
  ResultsHeader,
} from "@/components/results/results-header";
import { layoutFallbackMessages } from "@/components/results/results-notes";
import {
  ResultsToolbar,
  type ResultsNote,
  type ResultsView,
} from "@/components/results/results-toolbar";
import { FailedState, RunningState } from "@/components/results/running-state";
import {
  useClipExports,
  type ClipExports,
} from "@/components/results/use-clip-exports";
import {
  highlightsStatusOf,
  useFinishedHighlights,
} from "@/components/results/use-finished-highlights";
import { useJobResult } from "@/components/results/use-job-result";
import { TopBarTitle } from "@/components/shell/top-bar-title";
import { Button, ButtonLink } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { Spinner } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { getApiClient, SERVER_UNREACHABLE_MESSAGE } from "@/lib/api/client";
import type {
  AnalysisResult,
  Candidate,
  JobOptions,
  JobSummary,
} from "@/lib/api/types";
import { isYouTubeVideoId } from "@/lib/api/vod";
import {
  clipLayoutNote,
  isClipReady,
  isClipWorking,
  PENDING_CLIP,
} from "@/lib/clip-export";
import { analysisRange, rankedRange } from "@/lib/format";
import {
  highlightsDraft,
  highlightsEditingLeft,
  isTrimReset,
  rememberedTrims,
  type SavedTrim,
} from "@/lib/job-state";
import { channelParam } from "@/lib/library";
import {
  blockInSample,
  isSampleMode,
  SAMPLE_TOUR_EVENT,
  sampleTourRunning,
} from "@/lib/sample-mode";
import { effectiveClipCount } from "@/lib/clip-count";
import { clipContextOf, displayScores, scoreMeaning } from "@/lib/score";
import { TOP_CLIPS } from "@/lib/top-clips";
import {
  useHighlightsRender,
  type HighlightsRenderControl,
} from "@/lib/use-highlights-render";

export { TOP_CLIPS } from "@/lib/top-clips";

// The timeline view and the highlights dialog aren't on screen when the results first show, so
// they load in their own chunks (#241), fetched once the browser is idle so opening them stays
// instant. `LazyView` shows a placeholder while a chunk loads and a retry if it fails (#254).
const loadTimeline = () =>
  import("@/components/stream-timeline").then((m) => m.StreamTimeline);
const loadHighlights = () =>
  import("@/components/highlights-dialog").then((m) => m.HighlightsDialog);

const LOAD_FAILED_MESSAGE =
  "This part of the page didn't download. Check your connection and try again.";

/** Where the chosen view is remembered: grid or list (#308). */
export const VIEW_STORAGE_KEY = "autoclipper.results-view";

/**
 * The views a results page opens on. The timeline is a place to visit, not to land: picking it
 * isn't remembered, and an older visit that saved it opens on the grid, so a freshly finished
 * analysis always opens on its clips (#308).
 */
const REMEMBERED_VIEWS: readonly ResultsView[] = ["grid", "list"];

/** The scorers that rank a YouTube video's clips, which the toolbar explains by name. */
const YOUTUBE_RANKINGS = [
  "most_replayed",
  "chat_loudness",
  "loudness",
] as const;

function preloadWhenIdle(): () => void {
  // A failed prefetch is fine: opening the view loads the chunk again, with a retry.
  const preload = () => {
    loadTimeline().catch(() => undefined);
    loadHighlights().catch(() => undefined);
  };
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(preload, { timeout: 3000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = setTimeout(preload, 1000);
  return () => clearTimeout(id);
}

function storedView(): ResultsView {
  try {
    const value = window.localStorage.getItem(VIEW_STORAGE_KEY);
    if ((REMEMBERED_VIEWS as readonly string[]).includes(value ?? "")) {
      return value as ResultsView;
    }
    // A value an older version saved ("timeline") or anything else: drop it.
    if (value !== null) window.localStorage.removeItem(VIEW_STORAGE_KEY);
    return "grid";
  } catch {
    return "grid";
  }
}

/** Marks the history entry the clip pop-up added when it opened, so closing it goes back. */
const CLIP_ENTRY = "autoclipperClip";

function ownsHistoryEntry(): boolean {
  const state: unknown = window.history.state;
  return (
    typeof state === "object" &&
    state !== null &&
    (state as Record<string, unknown>)[CLIP_ENTRY] === true
  );
}

function urlWith(
  name: "clip" | "reused" | "highlights",
  value: string | null,
): URL {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(name, value);
  else url.searchParams.delete(name);
  return url;
}

/**
 * Set or remove a query parameter (`?clip=`, `?reused=`) without a navigation: Next's router
 * picks up `history.pushState` and `replaceState`, so `useSearchParams` follows and nothing is
 * fetched again. The state must not be Next's own (`history.state` passed back): Next skips
 * those calls as its own. Our marker is kept, so the entry stays ours.
 */
function replaceParam(
  name: "clip" | "reused" | "highlights",
  value: string | null,
) {
  window.history.replaceState(
    ownsHistoryEntry() ? { [CLIP_ENTRY]: true } : null,
    "",
    urlWith(name, value),
  );
}

/**
 * Show a clip in the pop-up. Opening it adds one history entry, so Back (or a phone's back
 * gesture) closes it; stepping to another clip replaces that entry.
 */
function showClipParam(candidateId: string, alreadyOpen: boolean) {
  if (alreadyOpen) {
    replaceParam("clip", candidateId);
  } else if (sampleTourRunning()) {
    // The sample tour keeps Back for leaving it: the clip opens in place (✕ still closes it).
    window.history.replaceState(null, "", urlWith("clip", candidateId));
  } else {
    window.history.pushState(
      { [CLIP_ENTRY]: true },
      "",
      urlWith("clip", candidateId),
    );
  }
}

/** Close the pop-up: back over the entry it added, or drop `?clip=` from a link it came from. */
function closeClipParam() {
  if (ownsHistoryEntry()) window.history.back();
  else replaceParam("clip", null);
}

export function ResultsScreen() {
  const { jobId } = useParams<{ jobId: string }>();
  // A new job (after Re-analyze) starts from a clean slate.
  return <JobResults key={jobId} jobId={jobId} />;
}

function JobResults({ jobId }: { jobId: string }) {
  const [attempt, setAttempt] = useState(0);
  const [reanalyzeOpen, setReanalyzeOpen] = useState(false);
  const { view, summary, reset } = useJobResult(jobId, attempt);
  const retry = useReanalyze(jobId);

  // The top bar only leads back to the Library (with this analysis outlined): the page itself
  // names the VOD, once (#308).
  const crumbs = (
    <TopBarTitle>
      <ResultsBackLink jobId={view.kind === "missing" ? null : jobId} />
    </TopBarTitle>
  );

  let body: ReactNode;
  switch (view.kind) {
    case "loading":
      body = <ResultsLoading />;
      break;
    case "active":
      body = <RunningState job={view.job} summary={summary} />;
      break;
    case "failed":
      body = (
        <FailedState
          job={view.job}
          summary={summary}
          onRetry={() => void retry.reanalyze()}
          retrying={retry.pending}
          retryError={retry.error}
        />
      );
      break;
    case "missing":
      // All that's known is that the server has no job with this ID (the server's own message
      // guesses at why).
      body = (
        <ErrorState
          heading="h1"
          tone="signal"
          title="Analysis not found"
          message={`There's no analysis ${jobId} in your Library: it may have been deleted, or the link is wrong.`}
          primaryAction={
            <ButtonLink href="/library" variant="primary">
              Open the Library
            </ButtonLink>
          }
          secondaryAction={
            <ButtonLink href="/" variant="ghost">
              Analyze a VOD
            </ButtonLink>
          }
        />
      );
      break;
    case "result_missing":
      // The job is in the Library, but its saved result JSON was removed from disk.
      body = (
        <ErrorState
          heading="h1"
          tone="signal"
          title="Result missing"
          message="The saved result file is missing on disk."
          primaryAction={
            <Button variant="primary" onClick={() => setReanalyzeOpen(true)}>
              Re-analyze
            </Button>
          }
          secondaryAction={
            <ButtonLink
              href={`/library?highlight=${encodeURIComponent(jobId)}`}
              variant="ghost"
            >
              Open the Library
            </ButtonLink>
          }
        />
      );
      break;
    case "error":
    case "offline":
      body = (
        <ErrorState
          heading="h1"
          alert
          title="Couldn't load the results"
          message={
            view.kind === "offline" ? SERVER_UNREACHABLE_MESSAGE : view.message
          }
          primaryAction={
            <Button
              variant="primary"
              onClick={() => {
                reset();
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </Button>
          }
        />
      );
      break;
    case "result":
      body = (
        <ResultsView
          jobId={jobId}
          result={view.result}
          options={view.job.options}
          summary={summary}
        />
      );
      break;
  }

  return (
    <>
      {crumbs}
      {body}
      {reanalyzeOpen && (
        <ReanalyzeDialog
          jobId={jobId}
          description="This analyzes the video again."
          onClose={() => setReanalyzeOpen(false)}
        />
      )}
    </>
  );
}

function ResultsLoading() {
  return (
    <div className="flex flex-col gap-6">
      <div role="status" className="sr-only">
        <h1>Loading the results…</h1>
      </div>
      <div className="flex items-center gap-3" aria-hidden="true">
        <Skeleton className="h-8 w-28 rounded-pill" />
        <Skeleton className="h-4 w-24" />
      </div>
      <ClipGridSkeleton count={TOP_CLIPS} label="Loading the clips" />
    </div>
  );
}

function ResultsView({
  jobId,
  result,
  options,
  summary,
}: {
  jobId: string;
  result: AnalysisResult;
  /** The job's options: its automatic clips and highlights video follow them (#268). */
  options: JobOptions | undefined;
  /** The job's summary: the VOD's thumbnail and the channel's login and avatar. */
  summary: JobSummary | null;
}) {
  // The VOD's thumbnail: the header's picture, and behind the grid's covers until they're ready.
  const thumbnailUrl = summary?.thumbnail_url ?? null;
  const exports = useClipExports(jobId, result, options);
  const { clips, captionsStatus, captionsFallback } = exports;
  const searchParams = useSearchParams();
  const [view, setView] = useState<ResultsView>(storedView);
  const [highlightsOpen, setHighlightsOpen] = useState(false);
  const [reanalyzeOpen, setReanalyzeOpen] = useState(false);

  // Coming back from the clip editor (its Back to highlights link, or browser Back) reopens
  // the picker: `?highlights=1` opens it and is dropped from the URL; a saved picker draft
  // opens it too when the page is shown again. Render-time state adjustment, like the clip
  // list's `wantsAll` below; the parameter is cleared outside render. Only while this page
  // shows: Next keeps it mounted, hidden, behind the editor and whatever page comes next.
  const showing =
    usePathname() === `/jobs/${encodeURIComponent(jobId)}/results`;
  const highlightsParam = showing ? searchParams.get("highlights") : null;
  if (
    showing &&
    !highlightsOpen &&
    (highlightsParam !== null ||
      (highlightsDraft(jobId) !== null && !highlightsEditingLeft(jobId)))
  ) {
    setHighlightsOpen(true);
  }
  useEffect(() => {
    if (highlightsParam !== null) replaceParam("highlights", null);
  }, [highlightsParam]);

  useEffect(() => preloadWhenIdle(), []);

  // Sample mode (#347): the tour starting over begins on the clips, not the Timeline.
  useEffect(() => {
    if (!isSampleMode()) return;
    const onTourRestart = () =>
      setView((current) => (current === "timeline" ? storedView() : current));
    window.addEventListener(SAMPLE_TOUR_EVENT, onTourRestart);
    return () => window.removeEventListener(SAMPLE_TOUR_EVENT, onTourRestart);
  }, []);

  const { vod } = result;
  const isYouTube = isYouTubeVideoId(vod.video_id);
  const rankedBy = isYouTube
    ? YOUTUBE_RANKINGS.find((name) => name === result.scorer?.name)
    : undefined;
  const candidates = result.candidates;
  const clipCount = effectiveClipCount(result, options);
  const top = useMemo(
    () => candidates.slice(0, clipCount),
    [candidates, clipCount],
  );
  // The result's clip total, VOD length and warnings: an older result's approximate grades
  // (`lib/score.ts`) measure against them, the same for its score, grades and reasons.
  const clipContext = useMemo(() => clipContextOf(result), [result]);
  const scores = useMemo(
    () => displayScores(candidates, clipContext),
    [candidates, clipContext],
  );
  // What the number is, as the result records it: the model's rating or the grade-based score.
  const meaning = useMemo(() => scoreMeaning(result), [result]);
  const ready = top.filter((c) => isClipReady(clips[c.candidate_id])).length;
  // The highlights video render, held here so closing its dialog doesn't stop it (#352): the
  // toolbar follows it and reopening the dialog shows it.
  const highlightsRender = useHighlightsRender();
  const followedState =
    highlightsRender.render.phase === "following"
      ? highlightsRender.render.video.state
      : highlightsRender.render.phase;
  // Asked again when the dialog closes, as clips finish (the job's own video comes after) and
  // when the followed render moves on.
  const finishedHighlights = useFinishedHighlights(
    jobId,
    `${highlightsOpen}:${ready}:${followedState}`,
  );
  const highlightsReadyS =
    highlightsRender.render.phase === "following" &&
    highlightsRender.render.video.state === "done"
      ? (highlightsRender.render.video.duration_s ?? 0)
      : finishedHighlights.readyS;
  const highlightsStatus = highlightsStatusOf(
    highlightsRender.render,
    finishedHighlights.readyS,
  );
  // A render the user asked for that's still going when the page opens (a reload, or back from
  // the editor): follow it, so the toolbar shows it like one started here.
  const resumeId = finishedHighlights.activeId;
  const { follow: followHighlights, isBusy: highlightsBusy } = highlightsRender;
  const idle = highlightsRender.render.phase === "idle";
  useEffect(() => {
    if (resumeId === null || !idle || highlightsOpen || highlightsBusy())
      return;
    followHighlights(
      () => getApiClient().getHighlights(resumeId),
      null,
      resumeId,
    );
  }, [resumeId, idle, highlightsOpen, followHighlights, highlightsBusy]);
  // Clips on their way (asked for, queued or rendering): idle, failed or unavailable ones aren't.
  const rendering = top.filter((c) =>
    isClipWorking(clips[c.candidate_id]),
  ).length;

  const notes: ResultsNote[] = result.warnings.map((warning) => ({
    key: warning.code,
    message: warning.message,
  }));
  // The optional AI helper (#385) was on but its call failed: the usual reasons show instead.
  const aiHelper = result.ai_helper;
  if (aiHelper?.state === "failed") {
    notes.push({
      key: "ai_helper_failed",
      message: `The AI helper didn't add summaries this time, so the usual reasons show. ${aiHelper.message ?? ""}`,
    });
  }
  // Finished clips that don't look exactly as asked (a split layout without a facecam, or a
  // layout or caption style the server no longer offers, § 6.1a): one plain entry per kind
  // here ("No facecam was found in clips 2–10, so they use a center crop."), and each clip's
  // pop-up gives its own note.
  const fellBack = top.flatMap((c) => {
    const clip = clips[c.candidate_id];
    return clip?.kind === "export" && clipLayoutNote(clip) !== null
      ? [{ rank: c.rank, export: clip.export }]
      : [];
  });
  layoutFallbackMessages(fellBack).forEach((message, index) =>
    notes.push({ key: `layout_fallback_${index}`, message }),
  );
  if (captionsStatus === "unavailable") {
    notes.push({
      key: "captions_unavailable",
      message:
        "Clips are rendered without captions: captioning isn't set up on this server (uv sync --extra captions and an FFmpeg build with libass).",
    });
  } else if (captionsFallback !== "none") {
    notes.push({
      key: "captions_fallback",
      message:
        captionsFallback === "done"
          ? "Captioning failed for some clips, so they were rendered without captions."
          : "Captioning failed for some clips; rendering them again without captions…",
    });
  }

  // The open clip lives in the URL. An unknown ID (an old link) opens nothing.
  const clipParam = searchParams.get("clip");
  const openClip = clipParam
    ? (candidates.find((c) => c.candidate_id === clipParam) ?? null)
    : null;
  // The arrows step through the job's clips, or through every moment once one beyond them was
  // opened (from the timeline or a link); stepping back up into the clips keeps the whole list
  // until the pop-up closes, so ↓ can get back down.
  const [stepsAll, setStepsAll] = useState(false);
  const wantsAll = openClip !== null && (stepsAll || openClip.rank > clipCount);
  if (wantsAll !== stepsAll) setStepsAll(wantsAll);
  const sequence = wantsAll ? candidates : top;

  // The job's clips render by themselves. A moment beyond them renders when it's opened from
  // the timeline or from a link (`?clip=` when the page loads), not while the arrows step past
  // it: a render takes minutes on a real server, so stepping offers "Render this clip" instead.
  const { ensure } = exports;
  const linkedClip = useRef(clipParam);
  useEffect(() => {
    const linked = candidates.find(
      (c) => c.candidate_id === linkedClip.current,
    );
    if (linked) ensure(linked);
  }, [candidates, ensure]);
  // Not asked for yet: past the job's clips, or any clip of a job that made none (§ 6.1a).
  const needsRender =
    openClip !== null &&
    (clips[openClip.candidate_id]?.kind === "idle" ||
      (openClip.rank > clipCount && !(openClip.candidate_id in clips)));

  // Read when a clip is opened, so the callbacks (and the memoized tiles) stay the same.
  const isOpen = useRef(false);
  // Closing goes back a history entry, which lands a moment later: a second close in between
  // (a double click on ✕) must not go back again and leave the page.
  const closing = useRef(false);
  useEffect(() => {
    isOpen.current = openClip !== null;
    if (openClip === null) closing.current = false;
  });
  const open = useCallback(
    (candidate: Candidate) =>
      showClipParam(candidate.candidate_id, isOpen.current),
    [],
  );
  const openFromTimeline = useCallback(
    (candidate: Candidate) => {
      ensure(candidate);
      showClipParam(candidate.candidate_id, isOpen.current);
    },
    [ensure],
  );
  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    closeClipParam();
  }, []);
  // The setup page opens an earlier finished analysis of the same VOD with `?reused=1`.
  const reused = searchParams.get("reused") === "1";

  function changeView(next: ResultsView) {
    setView(next);
    if (!REMEMBERED_VIEWS.includes(next)) return;
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // Storage blocked: the choice lasts for this visit.
    }
  }

  return (
    <div className="flex flex-col gap-6 sm:gap-8">
      <ResultsHeader
        vod={vod}
        thumbnailUrl={thumbnailUrl}
        channel={summary ? channelParam(summary) : null}
        avatarUrl={summary?.profile_image_url}
        reused={reused}
        range={analysisRange(rankedRange(result, options), vod.duration_s)}
        onReanalyze={() => {
          if (!blockInSample("reanalyze")) setReanalyzeOpen(true);
        }}
        onDismissReused={() => replaceParam("reused", null)}
      />
      {/* Positioned, so the header's glow fades out under it, not over it. */}
      <div className="relative flex flex-col gap-5">
        <ResultsToolbar
          jobId={jobId}
          view={view}
          onViewChange={changeView}
          shown={top.length}
          ready={ready}
          rendering={rendering}
          notes={notes}
          highlightsReadyS={highlightsReadyS}
          highlights={highlightsStatus}
          rankedBy={rankedBy}
          withChat={isYouTube && candidates.some((c) => c.grades?.chat?.grade)}
          rankedByModel={result.scorer?.kind === "trained_model"}
          ratingFollowsRank={result.display_score_is_model_rating === true}
          onOpenHighlights={() => {
            // Sample mode (#347): a highlights video renders on a PC; the note says so.
            if (!blockInSample("highlights")) setHighlightsOpen(true);
          }}
        />

        {top.length === 0 ? (
          <EmptyState
            title="No moments stood out"
            description={
              result.warnings.length > 0
                ? isYouTube
                  ? "Nothing could be ranked from the signals that were available for this video."
                  : "Nothing could be ranked from the signals that were available for this VOD."
                : isYouTube
                  ? "No part of this video was replayed much more than the rest, so there's nothing to rank."
                  : result.n_viewer_clips_total === 0
                    ? "Chat and audio stayed steady and nobody clipped this VOD, so there's nothing to rank."
                    : "Chat and audio stayed steady through this VOD, so there's nothing to rank."
            }
            action={
              <ButtonLink href="/" variant="primary">
                {isYouTube ? "Try another video" : "Try another VOD"}
              </ButtonLink>
            }
          />
        ) : view === "list" ? (
          <ol
            role="list"
            aria-label="Clips"
            data-tour="clips"
            className="grid grid-cols-1 gap-x-10 gap-y-9 xl:grid-cols-2"
          >
            {top.map((candidate) => (
              <li key={candidate.candidate_id}>
                <ClipRow
                  jobId={jobId}
                  candidate={candidate}
                  score={scores.get(candidate.candidate_id)}
                  meaning={meaning}
                  clip={clips[candidate.candidate_id] ?? PENDING_CLIP}
                  vod={vod}
                  warnings={result.warnings}
                  clipContext={clipContext}
                  onRetry={exports.retry}
                  onRender={
                    clips[candidate.candidate_id]?.kind === "idle"
                      ? exports.request
                      : undefined
                  }
                />
              </li>
            ))}
          </ol>
        ) : view === "timeline" ? (
          <TimelineView
            jobId={jobId}
            result={result}
            scores={scores}
            clipCount={clipCount}
            selectedId={openClip?.candidate_id ?? null}
            onOpen={openFromTimeline}
            onShowGrid={() => changeView("grid")}
          />
        ) : (
          <ClipGrid
            jobId={jobId}
            candidates={top}
            scores={scores}
            scoreLabel={meaning.label}
            clips={clips}
            vod={vod}
            backdrop={thumbnailUrl}
            onOpen={open}
            onRetry={exports.retry}
            onRender={exports.request}
            clipContext={clipContext}
          />
        )}
      </div>

      {openClip && (
        <ClipDialog
          jobId={jobId}
          candidate={openClip}
          score={scores.get(openClip.candidate_id)}
          meaning={meaning}
          clip={clips[openClip.candidate_id] ?? PENDING_CLIP}
          vod={vod}
          warnings={result.warnings}
          clipContext={clipContext}
          onRetry={exports.retry}
          onRender={needsRender ? exports.request : undefined}
          sequence={sequence}
          index={Math.max(
            0,
            sequence.findIndex((c) => c.candidate_id === openClip.candidate_id),
          )}
          onNavigate={open}
          onClose={close}
        />
      )}

      {highlightsOpen && (
        <Highlights
          jobId={jobId}
          result={result}
          top={top}
          exports={exports}
          thumbnailUrl={thumbnailUrl}
          render={highlightsRender}
          onClose={() => setHighlightsOpen(false)}
        />
      )}

      {reanalyzeOpen && (
        <ReanalyzeDialog
          jobId={jobId}
          onClose={() => setReanalyzeOpen(false)}
        />
      )}
    </div>
  );
}

function TimelineView({
  jobId,
  result,
  scores,
  clipCount,
  selectedId,
  onOpen,
  onShowGrid,
}: {
  jobId: string;
  result: AnalysisResult;
  scores: ReadonlyMap<string, number>;
  /** How many of the best moments are the analysis's clips. */
  clipCount: number;
  selectedId: string | null;
  onOpen: (candidate: Candidate) => void;
  onShowGrid: () => void;
}) {
  return (
    <LazyView
      load={loadTimeline}
      fallback={
        <div role="status" aria-label="Loading the timeline…">
          <Skeleton className="h-40 w-full rounded-card" />
        </div>
      }
      failure={(retryLoad) => (
        <ErrorState
          alert
          title="Couldn't load the timeline"
          message={LOAD_FAILED_MESSAGE}
          primaryAction={
            <Button size="sm" onClick={retryLoad}>
              Try again
            </Button>
          }
          secondaryAction={
            <Button variant="ghost" size="sm" onClick={onShowGrid}>
              Show the grid
            </Button>
          }
        />
      )}
    >
      {(StreamTimeline) => (
        <StreamTimeline
          jobId={jobId}
          durationS={result.vod.duration_s}
          candidates={result.candidates}
          scores={scores}
          selectedId={selectedId}
          onOpen={onOpen}
          activity={result.activity}
          analysisRange={result.analysis_range ?? null}
          topCount={clipCount}
        />
      )}
    </LazyView>
  );
}

function Highlights({
  jobId,
  result,
  top,
  exports,
  thumbnailUrl,
  render,
  onClose,
}: {
  jobId: string;
  result: AnalysisResult;
  top: Candidate[];
  exports: ClipExports;
  thumbnailUrl: string | null;
  render: HighlightsRenderControl;
  onClose: () => void;
}) {
  const { vod } = result;
  const thumbnails = Object.fromEntries(
    top.map((candidate) => [
      candidate.candidate_id,
      <ClipThumb
        key={candidate.candidate_id}
        clip={exports.clips[candidate.candidate_id]}
        backdrop={thumbnailUrl}
      />,
    ]),
  );
  return (
    <LazyView
      load={loadHighlights}
      fallback={
        <HighlightsShell onClose={onClose}>
          <div role="status" className="flex items-center gap-3 text-sm">
            <Spinner />
            <p className="text-ink-secondary">
              Loading the highlights video maker…
            </p>
          </div>
        </HighlightsShell>
      }
      failure={(retryLoad) => (
        <HighlightsShell onClose={onClose}>
          <ErrorState
            alert
            title="Couldn't open the highlights video maker"
            message={LOAD_FAILED_MESSAGE}
            primaryAction={
              <Button size="sm" onClick={retryLoad}>
                Try again
              </Button>
            }
            secondaryAction={
              <Button variant="ghost" size="sm" onClick={onClose}>
                Back to the results
              </Button>
            }
          />
        </HighlightsShell>
      )}
    >
      {(HighlightsDialog) => (
        <HighlightsDialog
          jobId={jobId}
          videoId={vod.video_id}
          channelName={vod.broadcaster_display_name}
          vodCreatedAt={vod.created_at}
          vodDurationS={vod.duration_s}
          candidates={top}
          initialTrims={initialTrims(jobId, top, exports)}
          exportBounds={exports.exportBounds}
          thumbnails={thumbnails}
          captionsStatus={exports.captionsStatus}
          automatic={exports.automatic}
          findLatest
          render={render}
          onClose={onClose}
        />
      )}
    </LazyView>
  );
}

/** Each moment's trim for the highlights video: the editor's, else the rendered clip's. */
function initialTrims(
  jobId: string,
  top: Candidate[],
  { clips }: ClipExports,
): Record<string, SavedTrim> {
  const savedTrims = rememberedTrims(jobId);
  const merged: Record<string, SavedTrim> = {};
  for (const candidate of top) {
    const saved = savedTrims[candidate.candidate_id];
    if (saved) {
      merged[candidate.candidate_id] = saved;
      continue;
    }
    if (isTrimReset(jobId, candidate.candidate_id)) continue;
    const clip = clips[candidate.candidate_id];
    if (clip?.kind === "export") {
      merged[candidate.candidate_id] = {
        start_s: clip.export.start_s,
        end_s: clip.export.end_s,
      };
    }
  }
  return merged;
}

/**
 * The highlights dialog's frame while its chunk loads or after it failed (#254): the shared
 * Dialog, so the focus trap, Escape and the close button work before the real dialog arrives.
 */
function HighlightsShell({
  onClose,
  children,
}: {
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog labelledBy="highlights-load-title" onClose={onClose} size="lg">
      <DialogHeader
        titleId="highlights-load-title"
        title="Highlights video"
        onClose={onClose}
      />
      <div className="px-5 pb-5 sm:px-6">{children}</div>
    </Dialog>
  );
}
