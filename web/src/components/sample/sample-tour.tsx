"use client";

// The sample's guided tour (#347): a stream's top clips → open a reviewed clip with speech
// (Kai's c004, caseoh_'s c001) → why it was picked → play it → the editor → a caption colour →
// Export (which, in the sample, explains that it renders on your PC). It starts by itself on the
// first visit to a results page (or with `?tour=1`), the banner's "Take the tour" starts it over,
// it works identically across Grid and List views, suspends off its supported routes, and
// reconciles navigation on Back and reload. Built on the generic `Walkthrough`.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";

import { buttonClasses } from "@/components/ui/button";
import {
  useWalkthrough,
  visibleElement,
  Walkthrough,
} from "@/components/walkthrough/walkthrough";
import type {
  WalkthroughLocation,
  WalkthroughStep,
} from "@/components/walkthrough/model";
import { getApiClient } from "@/lib/api/client";
import { loadSampleCuration } from "@/lib/api/sample";
import {
  DOWNLOAD_URL,
  SAMPLE_NOTE_CLOSED_EVENT,
  SAMPLE_TOUR_EVENT,
  sampleNote,
  subscribeSampleNote,
} from "@/lib/sample-mode";

const RESULTS_PATH = /^\/jobs\/([^/]+)\/results\/?$/;
const EDITOR_PATH = /^\/jobs\/([^/]+)\/results\/([^/]+)\/?$/;

/** The job a results or editor URL is about, or null. */
export function jobIdOf(pathname: string): string | null {
  const match = RESULTS_PATH.exec(pathname) ?? EDITOR_PATH.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

/** The candidate in an editor URL, or null. */
function editorCandidateOf(pathname: string): string | null {
  const match = EDITOR_PATH.exec(pathname);
  return match ? decodeURIComponent(match[2]) : null;
}

const clipOpen = (location: WalkthroughLocation) =>
  RESULTS_PATH.test(location.pathname) &&
  new URLSearchParams(location.search).has("clip");

const inEditor = (location: WalkthroughLocation) =>
  EDITOR_PATH.test(location.pathname);

const STEP_INDEX = {
  topClips: 0,
  openFirst: 1,
  why: 2,
  play: 3,
  openEditor: 4,
  captions: 5,
  captionColour: 6,
  export: 7,
  done: 8,
} as const;

const STATE_KEY = "autoclipper.sample-tour";
const CONTEXT_KEY = "autoclipper.sample-tour.context";
const SEEN_KEY = "autoclipper.sample-tour.seen";

interface TourContext {
  jobId: string;
  candidateId: string | null;
  rank: number | null;
}

let cachedContext: TourContext | null | undefined;
const contextListeners = new Set<() => void>();

function readStoredContext(): TourContext | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(CONTEXT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TourContext>;
    if (typeof parsed.jobId !== "string" || !parsed.jobId) return null;
    return {
      jobId: parsed.jobId,
      candidateId:
        typeof parsed.candidateId === "string" ? parsed.candidateId : null,
      rank: typeof parsed.rank === "number" ? parsed.rank : null,
    };
  } catch {
    return null;
  }
}

function getTourContext(): TourContext | null {
  if (cachedContext === undefined) cachedContext = readStoredContext();
  return cachedContext;
}

function setTourContext(next: TourContext | null): void {
  const prev = getTourContext();
  if (
    prev?.jobId === next?.jobId &&
    prev?.candidateId === next?.candidateId &&
    prev?.rank === next?.rank
  ) {
    return;
  }
  cachedContext = next;
  try {
    if (next === null) window.sessionStorage.removeItem(CONTEXT_KEY);
    else window.sessionStorage.setItem(CONTEXT_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable.
  }
  for (const listener of contextListeners) listener();
}

function subscribeTourContext(listener: () => void): () => void {
  contextListeners.add(listener);
  return () => contextListeners.delete(listener);
}

function seen(): boolean {
  try {
    return window.localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

function markSeen(): void {
  try {
    window.localStorage.setItem(SEEN_KEY, "1");
  } catch {
    // Without storage it may start again next visit; that's all.
  }
}

/** Drop `?tour=1` from the address without a navigation. */
function dropTourParam(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("tour")) return;
  url.searchParams.delete("tour");
  window.history.replaceState(window.history.state, "", url);
}

/** Open a clip pop-up on the current results page (works across Grid, List and Timeline views). */
function openClipParam(candidateId: string): void {
  const url = new URL(window.location.href);
  url.searchParams.set("clip", candidateId);
  window.history.pushState({ autoclipperClip: true }, "", url);
}

/** Close the clip pop-up on the current results page without leaving the page. */
function closeClipParam(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("clip")) return;
  url.searchParams.delete("clip");
  window.history.replaceState(null, "", url);
}

export function buildSampleTourSteps(
  candidateId: string | null,
  rank: number | null,
): readonly WalkthroughStep[] {
  const openTarget = candidateId
    ? `[data-tour-candidate="${candidateId}"]`
    : "[data-tour-candidate], [data-tour-rank]";
  const clipLabel = rank !== null ? `clip #${rank}` : "this clip";
  return [
    {
      id: "top-clips",
      // Anchor to the compact results toolbar so on 375 px phones the card docks below
      // without covering the first row of clips.
      target: '[data-tour="results-toolbar"]',
      placement: "bottom",
      title: "This stream's top moments",
      body: "AutoClipper read this stream's chat and audio and ranked the moments where it went off. Each one is already cut to 9:16 and captioned.",
      waitMs: 8000,
    },
    {
      id: "open-first",
      target: openTarget,
      placement: "right",
      title: `Open ${clipLabel}`,
      body: "Open it (or press Next) to see it up close with its burned-in captions.",
      advanceOn: { kind: "page", matches: clipOpen },
    },
    {
      id: "why",
      target: '[data-tour="clip-why"]',
      placement: "bottom",
      title: "Why it was picked",
      body: "The score says how strong the moment was, out of 100. The grades break it down: how hard chat reacted, how loud the stream got and how many viewers clipped it. Under them, the reason in plain words.",
      waitMs: 4000,
    },
    {
      id: "play",
      target: '[data-tour="clip-player"]',
      placement: "right",
      title: "Play it",
      body: "This is the finished clip: 9:16, captions burned in, ready to download or share.",
      nextClicks: 'button[aria-label^="Play"]',
      advanceOn: {
        kind: "dom",
        event: "play",
        selector: '[data-tour="clip-player"] video',
      },
    },
    {
      id: "open-editor",
      target: '[data-tour="clip-edit"]',
      placement: "top",
      title: "Open the editor",
      body: "Trim the clip, change its layout or restyle its captions.",
      advanceOn: { kind: "page", matches: inEditor },
    },
    {
      id: "captions",
      target: '[data-tour="editor-captions"]',
      placement: "left",
      title: "Restyle the captions",
      body: "Open Captions to change how the words look.",
      nextClicks: true,
      advanceOn: {
        kind: "appears",
        selector: '[data-testid="caption-options"]',
      },
      waitMs: 8000,
    },
    {
      id: "caption-colour",
      target: '[data-testid="caption-options"] [role="radiogroup"]',
      placement: "left",
      title: "Try a caption colour",
      body: "Pick a text colour. The preview changes as you go.",
      advanceOn: {
        kind: "dom",
        event: "click",
        selector: '[data-testid="caption-options"] [role="radio"]',
      },
    },
    {
      id: "export",
      target: '[data-tour="editor-export"]',
      placement: "bottom",
      title: "Export",
      body: "In the app, Export renders your edit into a new MP4 on your PC. Press it to see how that works here.",
      nextClicks: "button",
      advanceOn: { kind: "window", event: SAMPLE_NOTE_CLOSED_EVENT },
    },
    {
      id: "done",
      title: "That's the tour",
      body: "Look around: the other clips, the Timeline view, or the other stream in the Library. To find the best moments of your own streams, download AutoClipper.",
    },
  ];
}

export const SAMPLE_TOUR_STEPS: readonly WalkthroughStep[] =
  buildSampleTourSteps(null, null);

type ExpectedRoute = "results" | "clip-open" | "editor" | null;

/** The sample tour, over every page (mounted once in sample mode). */
export function SampleTour() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const search = searchParams.toString();
  const location = useMemo(() => ({ pathname, search }), [pathname, search]);
  const currentJobId = jobIdOf(pathname);
  const openClipId = new URLSearchParams(search).get("clip");
  const editorCid = editorCandidateOf(pathname);
  const onResults = RESULTS_PATH.test(pathname);
  const onEditor = EDITOR_PATH.test(pathname);

  const context = useSyncExternalStore(
    subscribeTourContext,
    getTourContext,
    () => null,
  );

  // Resolve the tour clip (e.g. Kai's c004 with speech, caseoh_'s c001) for the active job.
  const activeJobId = context?.jobId ?? currentJobId;
  useEffect(() => {
    if (!activeJobId) return;
    let cancelled = false;
    loadSampleCuration(activeJobId)
      .then((info) => {
        if (cancelled) return;
        const current = getTourContext();
        if (current && current.jobId !== activeJobId) return;
        setTourContext({
          jobId: activeJobId,
          candidateId: info.tourCandidateId,
          rank: info.tourRank,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeJobId]);

  const expectingRef = useRef<ExpectedRoute>(null);
  const clearExpectingTimer = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const expectRoute = useCallback((route: ExpectedRoute) => {
    expectingRef.current = route;
    if (clearExpectingTimer.current) clearTimeout(clearExpectingTimer.current);
    if (route !== null) {
      clearExpectingTimer.current = setTimeout(() => {
        expectingRef.current = null;
      }, 2000);
    }
  }, []);
  useEffect(
    () => () => {
      if (clearExpectingTimer.current)
        clearTimeout(clearExpectingTimer.current);
    },
    [],
  );

  // Clear `expectingRef` as soon as the URL reaches the expected route.
  useEffect(() => {
    const expected = expectingRef.current;
    if (
      (expected === "results" && onResults && !openClipId) ||
      (expected === "clip-open" && onResults && Boolean(openClipId)) ||
      (expected === "editor" && onEditor)
    ) {
      expectingRef.current = null;
    }
  }, [onResults, onEditor, openClipId]);

  const targetCandidateId = context?.candidateId ?? null;
  const targetRank = context?.rank ?? null;

  const steps = useMemo(
    () => buildSampleTourSteps(targetCandidateId, targetRank),
    [targetCandidateId, targetRank],
  );

  const [state, dispatch] = useWalkthrough(steps, { storageKey: STATE_KEY });
  const note = useSyncExternalStore(
    subscribeSampleNote,
    sampleNote,
    () => null,
  );
  const asked = new URLSearchParams(search).get("tour") === "1";
  const idle = state.status === "idle";

  // The first visit to a results page starts the tour, and so does `?tour=1`.
  useEffect(() => {
    if (asked) dropTourParam();
    if (!onResults || currentJobId === null || !(asked || (idle && !seen()))) {
      return;
    }
    markSeen();
    const prev = getTourContext();
    setTourContext({
      jobId: currentJobId,
      candidateId: prev?.jobId === currentJobId ? prev.candidateId : null,
      rank: prev?.jobId === currentJobId ? prev.rank : null,
    });
    expectRoute(null);
    dispatch({ type: "restart" });
  }, [asked, onResults, currentJobId, idle, expectRoute, dispatch]);

  // The banner's "Take the tour": start over on this stream's results (or the first sample's).
  useEffect(() => {
    let cancelled = false;
    async function startOver() {
      let jobId = jobIdOf(pathname);
      if (jobId === null) {
        try {
          jobId =
            (await getApiClient().listJobs({ limit: 1 })).items[0]?.job_id ??
            null;
        } catch {
          jobId = null;
        }
      }
      if (cancelled || jobId === null) return;
      const href = `/jobs/${encodeURIComponent(jobId)}/results`;
      const prev = getTourContext();
      setTourContext({
        jobId,
        candidateId: prev?.jobId === jobId ? prev.candidateId : null,
        rank: prev?.jobId === jobId ? prev.rank : null,
      });
      if (pathname !== href || search !== "") {
        expectRoute("results");
        router.push(href);
      } else {
        expectRoute(null);
      }
      markSeen();
      dispatch({ type: "restart" });
    }
    const listener = () => void startOver();
    window.addEventListener(SAMPLE_TOUR_EVENT, listener);
    return () => {
      cancelled = true;
      window.removeEventListener(SAMPLE_TOUR_EVENT, listener);
    };
  }, [pathname, search, router, expectRoute, dispatch]);

  // Supported routes: only the tour's own job (its results page or editor). Off those routes
  // (e.g. Library, Start, Settings, Channels, or another job), suspend the tour cleanly.
  const tourJobId = context?.jobId ?? null;
  const supported =
    currentJobId !== null &&
    (tourJobId === null || currentJobId === tourJobId) &&
    (onResults || onEditor);

  // Reconcile the step against the route on reload, browser Back, or closing the clip pop-up.
  const reconciledOnMount = useRef(false);
  useEffect(() => {
    if (
      state.status !== "running" ||
      !supported ||
      expectingRef.current !== null
    ) {
      return;
    }
    const firstCheck = !reconciledOnMount.current;
    reconciledOnMount.current = true;
    const idx = state.index;
    if (onResults && !openClipId) {
      if (idx >= STEP_INDEX.why) {
        dispatch({ type: "goTo", index: STEP_INDEX.openFirst });
      }
    } else if (onResults && openClipId) {
      if (idx >= STEP_INDEX.captions) {
        dispatch({ type: "goTo", index: STEP_INDEX.openEditor });
      } else if (firstCheck && idx === STEP_INDEX.openFirst) {
        dispatch({ type: "goTo", index: STEP_INDEX.why });
      }
    } else if (onEditor) {
      if (idx < STEP_INDEX.captions) {
        dispatch({ type: "goTo", index: STEP_INDEX.captions });
      } else if (
        firstCheck &&
        idx === STEP_INDEX.captionColour &&
        visibleElement('[data-testid="caption-options"]') === null
      ) {
        // After reloading the editor, the Captions panel starts closed.
        dispatch({ type: "goTo", index: STEP_INDEX.captions });
      }
    }
  }, [
    state.status,
    state.index,
    supported,
    onResults,
    onEditor,
    openClipId,
    dispatch,
  ]);

  const handleNext = useCallback(
    (step: WalkthroughStep) => {
      if (step.id === "open-first") {
        const fallbackEl = document.querySelector<HTMLElement>(
          "[data-tour-candidate]",
        );
        const cid =
          targetCandidateId ??
          fallbackEl?.getAttribute("data-tour-candidate") ??
          "c001";
        expectRoute("clip-open");
        openClipParam(cid);
      } else if (step.id === "open-editor") {
        const jobId = context?.jobId ?? currentJobId;
        const cid = openClipId ?? targetCandidateId ?? "c001";
        if (!jobId) return;
        expectRoute("editor");
        router.push(
          `/jobs/${encodeURIComponent(jobId)}/results/${encodeURIComponent(cid)}`,
        );
      }
    },
    [
      targetCandidateId,
      context?.jobId,
      currentJobId,
      openClipId,
      router,
      expectRoute,
    ],
  );

  const handleBack = useCallback(
    (fromStep: WalkthroughStep, toStep: WalkthroughStep) => {
      const jobId = context?.jobId ?? currentJobId;
      if (fromStep.id === "why" && toStep.id === "open-first") {
        expectRoute("results");
        closeClipParam();
      } else if (
        fromStep.id === "captions" &&
        toStep.id === "open-editor" &&
        jobId
      ) {
        const cid = editorCid ?? targetCandidateId ?? "c001";
        expectRoute("clip-open");
        router.push(
          `/jobs/${encodeURIComponent(jobId)}/results?clip=${encodeURIComponent(cid)}`,
        );
      } else if (fromStep.id === "caption-colour" && toStep.id === "captions") {
        const toggle = document.querySelector<HTMLButtonElement>(
          '[data-tour="editor-captions"][aria-pressed="true"]',
        );
        toggle?.click();
      } else if (fromStep.id === "export" && toStep.id === "caption-colour") {
        const toggle = document.querySelector<HTMLButtonElement>(
          '[data-tour="editor-captions"][aria-pressed="false"]',
        );
        toggle?.click();
      }
    },
    [
      context?.jobId,
      currentJobId,
      editorCid,
      targetCandidateId,
      router,
      expectRoute,
    ],
  );

  // While the tour sits on step 0 (`top-clips`) and the visitor opens a clip directly to explore,
  // pause the tour card so the clip dialog owns focus & Escape; closing it reveals the card again.
  const pausedForClipExplore =
    state.status === "running" &&
    state.index === STEP_INDEX.topClips &&
    onResults &&
    Boolean(openClipId);

  return (
    <Walkthrough
      steps={steps}
      state={state}
      dispatch={dispatch}
      location={location}
      label="Tour"
      finishLabel="Done"
      finishExtra={
        <a
          href={DOWNLOAD_URL}
          className={buttonClasses({ variant: "secondary", size: "sm" })}
        >
          Download
        </a>
      }
      onNext={handleNext}
      onBack={handleBack}
      paused={note !== null || pausedForClipExplore}
      suspended={!supported}
    />
  );
}
