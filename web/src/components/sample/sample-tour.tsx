"use client";

// The sample's guided tour (#347), seven steps: open the stream's tour clip (a reviewed clip with
// speech) → why it was picked → play it → open the editor → pick a caption colour → export and
// download → done ("Download the app", or "Explore the sample" back to its home). A first visit
// to the Start page, the Library or a results page, or any page with `?tour=1`, gets a small
// welcome card after a beat: "Take the tour" starts it, "Maybe later" leaves a slim bar at the
// top until they take it or close it. Settings → Help → "Restart the tour" starts it over. The
// steps that ask the visitor to do something wait for it (Next stays off; Skip always works); once
// done, the card stays for a calm pause with a thin fill across its bottom (the clip plays for
// two seconds, still lit) before the next step shows. While it runs, the pages it leads to
// replace the history entry, so browser Back leaves the tour for where the visitor was before it.
// It works across the Grid, List and Timeline views, suspends off its supported routes, and
// reconciles navigation on reload.
// A link to an analysis the sample doesn't have goes to the Library and offers the tour there.
// Built on the generic `Walkthrough`.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { buttonClasses } from "@/components/ui/button";
import { DownloadIcon } from "@/components/ui/icons";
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
import {
  loadSampleCuration,
  setSampleRendersUnchanged,
} from "@/lib/api/sample";
import {
  DOWNLOAD_URL,
  SAMPLE_TOUR_EVENT,
  SAMPLE_TOUR_STATE_KEY,
  sampleNote,
  subscribeSampleNote,
} from "@/lib/sample-mode";

import { SampleTourBanner, SampleWelcome } from "./sample-welcome";

const RESULTS_PATH = /^\/jobs\/([^/]+)\/results\/?$/;
const EDITOR_PATH = /^\/jobs\/([^/]+)\/results\/([^/]+)\/?$/;

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** The job a results or editor URL is about, or null. */
export function jobIdOf(pathname: string): string | null {
  const match = RESULTS_PATH.exec(pathname) ?? EDITOR_PATH.exec(pathname);
  return match ? safeDecode(match[1]) : null;
}

/** The candidate in an editor URL, or null. */
function editorCandidateOf(pathname: string): string | null {
  const match = EDITOR_PATH.exec(pathname);
  return match ? safeDecode(match[2]) : null;
}

const clipOpen = (location: WalkthroughLocation) =>
  RESULTS_PATH.test(location.pathname) &&
  new URLSearchParams(location.search).has("clip");

const inEditor = (location: WalkthroughLocation) =>
  EDITOR_PATH.test(location.pathname);

/** Pages where opening the sample for the first time offers the tour (with results pages). */
const ENTRY_PATH = /^\/(?:library\/?)?$/;
/** Pages without the app's top bar (the editor, the setup page): no tour bar there. */
const FOCUS_PATH = /^\/(?:new\/?$|jobs\/[^/]+\/results\/[^/]+\/?$)/;
/** The beat between the page showing and the welcome card asking. */
export const WELCOME_DELAY_MS = 700;

const STEP_INDEX = {
  openFirst: 0,
  why: 1,
  play: 2,
  openEditor: 3,
  captions: 4,
  export: 5,
  done: 6,
} as const;

const CONTEXT_KEY = "autoclipper.sample-tour.context";
/**
 * Whether this browser was offered the tour: unset (never), `later` (said "Maybe later": the
 * bar shows), `dismissed` (closed the bar), or `1` (took the tour).
 */
const SEEN_KEY = "autoclipper.sample-tour.seen";

const PLAYER = '[data-tour="clip-player"]';
const PLAYER_VIDEO = `${PLAYER} video`;
/** How long the clip plays before the next step's text shows (a pause shows it sooner). */
export const WATCH_MS = 2000;
const COLOUR_SWATCHES = '[data-testid="caption-options"] [role="radiogroup"]';
const EXPORTED_DOWNLOAD = '[data-tour="editor-export"] a[download]';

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

type Offer = "new" | "later" | "done";

const offerListeners = new Set<() => void>();
/** The answer, kept here too when the browser has no storage (it asks again next visit). */
let offerInMemory: string | null = null;

function offerOf(value: string | null): Offer {
  return value === null ? "new" : value === "later" ? "later" : "done";
}

/** Whether the tour was offered here (see `SEEN_KEY`). */
function readOffer(): Offer {
  try {
    return offerOf(window.localStorage.getItem(SEEN_KEY));
  } catch {
    return offerOf(offerInMemory);
  }
}

function writeOffer(value: "later" | "dismissed" | "1"): void {
  try {
    window.localStorage.setItem(SEEN_KEY, value);
  } catch {
    offerInMemory = value;
  }
  for (const listener of offerListeners) listener();
}

function subscribeOffer(listener: () => void): () => void {
  offerListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    offerListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function markSeen(): void {
  writeOffer("1");
}

/**
 * Drop `?tour=1` from the address without a navigation. The state isn't Next's own, so Next's
 * router (and `useSearchParams`) follows.
 */
function dropTourParam(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("tour")) return;
  url.searchParams.delete("tour");
  window.history.replaceState(null, "", url);
}

/** Close the clip pop-up on the current results page without leaving the page. */
function closeClipParam(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("clip")) return;
  url.searchParams.delete("clip");
  window.history.replaceState(null, "", url);
}

/** The sample's analyses, newest first (the order the Library shows). */
let knownJobs: Promise<string[]> | null = null;
function sampleJobIds(): Promise<string[]> {
  knownJobs ??= getApiClient()
    .listJobs({ limit: 50 })
    .then((page) => page.items.map((job) => job.job_id));
  knownJobs.catch(() => {
    knownJobs = null;
  });
  return knownJobs;
}

/**
 * Open a clip pop-up on the current results page (the List view has no pop-up to open), in
 * place: the tour keeps browser Back for leaving it.
 */
function openClipParam(candidateId: string): void {
  const url = new URL(window.location.href);
  url.searchParams.set("clip", candidateId);
  window.history.replaceState(null, "", url);
}

/** The List view: each clip is a row with everything inline, and no pop-up of its own. */
function inListView(): boolean {
  return (
    visibleElement('[data-testid="clip-row"][data-tour-candidate]') !== null
  );
}

/** Whether the clip pop-up's video is playing. */
function playerPlaying(): boolean {
  const video = document.querySelector<HTMLVideoElement>(PLAYER_VIDEO);
  return video !== null && !video.paused && !video.ended;
}

export function buildSampleTourSteps(
  candidateId: string | null,
  rank: number | null,
): readonly WalkthroughStep[] {
  const openTarget = candidateId
    ? `[data-tour-candidate="${candidateId}"]`
    : "[data-tour-candidate], [data-tour-rank]";
  const clipLabel = rank !== null ? `clip #${rank}` : "a clip";
  return [
    {
      id: "open-first",
      target: openTarget,
      placement: "right",
      title: "This stream's top moments",
      body: `Each one is ready to post: a vertical clip with captions. Open ${clipLabel}.`,
      // In the List view Next opens it (`handleNext`); elsewhere the visitor does.
      action: { hint: "Open the clip to continue", isDone: inListView },
      advanceOn: { kind: "page", matches: clipOpen },
    },
    {
      id: "why",
      target: '[data-tour="clip-why"]',
      placement: "bottom",
      title: "Why it was picked",
      body: "Clips are in rank order. The ring is the moment's score; the grades show chat, loudness and viewer clips.",
      waitMs: 4000,
    },
    {
      id: "play",
      target: PLAYER,
      placement: "right",
      title: "Play it",
      body: "This is the finished clip, captions and all.",
      action: { hint: "Press play to continue", isDone: playerPlaying },
      advanceOn: { kind: "dom", event: "play", selector: PLAYER_VIDEO },
      // Let them watch: the clip stays lit, and the next step waits a few seconds (or the pause).
      restAfter: {
        ms: WATCH_MS,
        endsEarly: () => !playerPlaying(),
        keepSpotlight: true,
      },
    },
    {
      id: "open-editor",
      target: '[data-tour="clip-edit"]',
      // The clip may still be playing: it stays lit with the button.
      spotlight: `${PLAYER}, [data-tour="clip-edit"]`,
      placement: "top",
      title: "Open the editor",
      body: "Trim the clip, change its layout or restyle its captions.",
      action: { hint: "Press Edit clip to continue" },
      advanceOn: { kind: "page", matches: inEditor },
    },
    {
      id: "captions",
      target: [COLOUR_SWATCHES, '[data-tour="editor-captions"]'],
      placement: "left",
      title: "Pick a caption colour",
      body: "Open Captions, then pick a text colour. The words on the clip change with it.",
      action: {
        hint: "Pick a colour to continue",
        doneOn: {
          kind: "dom",
          event: "click",
          selector: `${COLOUR_SWATCHES} [role="radio"]`,
        },
      },
      waitMs: 8000,
    },
    {
      id: "export",
      target: '[data-tour="editor-export"]',
      placement: "bottom",
      title: "Export",
      body: "Make the clip with your changes. In the app, it renders on your PC.",
      action: {
        hint: "Press Export to continue",
        isDone: () => visibleElement(EXPORTED_DOWNLOAD) !== null,
        doneTitle: "Download your clip",
        doneBody:
          "Here you get the clip as it was made. The app renders your edits on your PC.",
      },
    },
    {
      id: "done",
      title: "That's the tour",
      body: "Look around the other clips, see the math in Settings → How it works, or download the app.",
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

  // The sample's analyses: a link to anything else (an old sample's ID) isn't a tour stop.
  const [jobIds, setJobIds] = useState<readonly string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    sampleJobIds()
      .then((ids) => {
        if (!cancelled) setJobIds(ids);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const known = useCallback(
    (jobId: string | null) =>
      jobId !== null && jobIds?.includes(jobId) === true,
    [jobIds],
  );

  // A stored tour context from an older sample (or a bad link) is dropped.
  useEffect(() => {
    if (jobIds !== null && context !== null && !known(context.jobId)) {
      setTourContext(null);
    }
  }, [jobIds, context, known]);

  // Resolve the tour clip for the active job (the card waits for it, so it never points at
  // the wrong clip first).
  const [resolvedJobId, setResolvedJobId] = useState<string | null>(null);
  const activeJobId =
    context?.jobId ?? (known(currentJobId) ? currentJobId : null);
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
        setResolvedJobId(activeJobId);
      })
      .catch(() => {
        // No curation info: the tour points at the first clip instead.
        if (!cancelled) setResolvedJobId(activeJobId);
      });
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

  const [state, dispatch] = useWalkthrough(steps, {
    storageKey: SAMPLE_TOUR_STATE_KEY,
  });
  const note = useSyncExternalStore(
    subscribeSampleNote,
    sampleNote,
    () => null,
  );
  const offer = useSyncExternalStore(subscribeOffer, readOffer, () => "done");
  const asked = new URLSearchParams(search).get("tour") === "1";
  const idle = state.status === "idle";
  const running = state.status === "running";

  // Start over on `jobId`'s results (this page's stream when it's in the sample, else the
  // Library's first): "Take the tour" and Settings' "Restart the tour". From the pages it's
  // offered on (Start, Library, results) it takes that page's place in the history; from
  // anywhere else (Settings) it adds one, so browser Back returns there.
  const startOver = useCallback(
    (jobId: string | null) => {
      if (jobIds === null) return;
      const target = jobId !== null && known(jobId) ? jobId : jobIds[0];
      if (target === undefined) return;
      const href = `/jobs/${encodeURIComponent(target)}/results`;
      const prev = getTourContext();
      setTourContext({
        jobId: target,
        candidateId: prev?.jobId === target ? prev.candidateId : null,
        rank: prev?.jobId === target ? prev.rank : null,
      });
      const here = window.location.pathname;
      if (here !== href || window.location.search !== "") {
        expectRoute("results");
        if (ENTRY_PATH.test(here) || RESULTS_PATH.test(here)) {
          router.replace(href);
        } else {
          router.push(href);
        }
      } else {
        expectRoute(null);
      }
      markSeen();
      dispatch({ type: "restart" });
    },
    [jobIds, known, expectRoute, router, dispatch],
  );

  // A link to an analysis the sample doesn't have: the Library, offering the tour.
  useEffect(() => {
    if (jobIds === null || currentJobId === null || known(currentJobId)) return;
    router.replace("/library?tour=1");
  }, [jobIds, currentJobId, known, router]);

  // Opening the sample offers the tour after a beat: `?tour=1` anywhere, or the first visit to
  // the Start page, the Library or a results page.
  const [welcoming, setWelcoming] = useState(false);
  // A `?tour=1` already answered (until the address drops it), so it asks once.
  const askAnswered = useRef(false);
  useEffect(() => {
    if (!asked) askAnswered.current = false;
  }, [asked]);
  useEffect(() => {
    if (jobIds === null || welcoming) return;
    if (currentJobId !== null && !known(currentJobId)) return;
    const firstVisit =
      idle && offer === "new" && (onResults || ENTRY_PATH.test(pathname));
    if (!(asked && !askAnswered.current) && !firstVisit) return;
    const timer = window.setTimeout(() => {
      askAnswered.current = asked;
      dropTourParam();
      setWelcoming(true);
    }, WELCOME_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [
    jobIds,
    welcoming,
    asked,
    idle,
    offer,
    onResults,
    pathname,
    currentJobId,
    known,
  ]);
  const takeTour = useCallback(() => {
    setWelcoming(false);
    startOver(jobIdOf(window.location.pathname));
  }, [startOver]);
  const later = useCallback(() => {
    setWelcoming(false);
    writeOffer("later");
  }, []);

  // Settings' "Restart the tour". Pressed before the sample's list has loaded, it waits for it
  // instead of doing nothing.
  const restartAsked = useRef(false);
  useEffect(() => {
    const listener = () => {
      if (jobIds === null) {
        restartAsked.current = true;
      } else {
        setWelcoming(false);
        startOver(jobIdOf(window.location.pathname));
      }
    };
    window.addEventListener(SAMPLE_TOUR_EVENT, listener);
    return () => window.removeEventListener(SAMPLE_TOUR_EVENT, listener);
  }, [jobIds, startOver]);
  useEffect(() => {
    if (jobIds === null || !restartAsked.current) return;
    restartAsked.current = false;
    startOver(jobIdOf(window.location.pathname));
  }, [jobIds, startOver]);

  // Supported routes: only the tour's own job (its results page or editor). Off those routes
  // (e.g. Library, Start, Settings, Channels, or another job), suspend the tour cleanly.
  const tourJobId = context?.jobId ?? null;
  const supported =
    currentJobId !== null &&
    known(currentJobId) &&
    resolvedJobId === currentJobId &&
    (tourJobId === null || currentJobId === tourJobId) &&
    (onResults || onEditor);

  // On the tour's Export step, an export with nothing changed still shows its render, so the
  // step looks the same whichever colour was picked.
  const onExportStep =
    state.status === "running" &&
    supported &&
    onEditor &&
    state.index === STEP_INDEX.export;
  useEffect(() => {
    setSampleRendersUnchanged(onExportStep);
    return () => setSampleRendersUnchanged(false);
  }, [onExportStep]);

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
    } else if (onEditor && idx < STEP_INDEX.openEditor) {
      // From earlier steps (a reload or Back): jump ahead. From Open the editor itself, that
      // step's page trigger moves on after the calm pause, so leave that pause to hold.
      dispatch({ type: "goTo", index: STEP_INDEX.captions });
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
      if (step.id === "done") {
        // "Explore the sample": its home, in place of the page the tour ended on.
        router.replace("/");
        return;
      }
      if (step.id !== "open-first") return;
      const cid =
        targetCandidateId ??
        document
          .querySelector<HTMLElement>("[data-tour-candidate]")
          ?.getAttribute("data-tour-candidate") ??
        null;
      if (cid === null) return;
      expectRoute("clip-open");
      openClipParam(cid);
    },
    [targetCandidateId, expectRoute, router],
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
        router.replace(
          `/jobs/${encodeURIComponent(jobId)}/results?clip=${encodeURIComponent(cid)}`,
        );
      } else if (fromStep.id === "export" && toStep.id === "captions") {
        // Back to the colours: open the Captions panel again if it was closed.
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

  // The bar for "Maybe later", on the pages with the app's top bar, while no tour runs.
  const banner =
    offer === "later" && !welcoming && !running && !FOCUS_PATH.test(pathname);

  return (
    <>
      {banner && (
        <SampleTourBanner
          onTake={takeTour}
          onDismiss={() => writeOffer("dismissed")}
        />
      )}
      {welcoming && note === null && (
        <SampleWelcome onTake={takeTour} onLater={later} />
      )}
      <Walkthrough
        steps={steps}
        state={state}
        dispatch={dispatch}
        location={location}
        label="Tour"
        finishLabel="Explore the sample"
        finishSecondary
        finishBack={false}
        finishExtra={
          <a href={DOWNLOAD_URL} className={buttonClasses({ size: "sm" })}>
            <DownloadIcon className="size-4" />
            Download the app
          </a>
        }
        onNext={handleNext}
        onBack={handleBack}
        paused={note !== null || welcoming}
        suspended={!supported}
        celebrate
      />
    </>
  );
}
