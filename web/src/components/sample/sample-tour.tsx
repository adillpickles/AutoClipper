"use client";

// The sample's guided tour (#347): a stream's top clips → open #1 → why it was picked → play
// it → the editor → a caption colour → Export (which, in the sample, explains that it renders on
// your PC). It starts by itself on the first visit to a results page (or with `?tour=1`), the
// banner's "Tour" starts it over, and it never stops the visitor from exploring. Built on the
// generic `Walkthrough`; these steps are only data.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { buttonClasses } from "@/components/ui/button";
import {
  useWalkthrough,
  Walkthrough,
} from "@/components/walkthrough/walkthrough";
import type {
  WalkthroughLocation,
  WalkthroughStep,
} from "@/components/walkthrough/model";
import { getApiClient } from "@/lib/api/client";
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

const clipOpen = (location: WalkthroughLocation) =>
  RESULTS_PATH.test(location.pathname) &&
  new URLSearchParams(location.search).has("clip");

const inEditor = (location: WalkthroughLocation) =>
  EDITOR_PATH.test(location.pathname);

export const SAMPLE_TOUR_STEPS: readonly WalkthroughStep[] = [
  {
    id: "top-clips",
    target: '[data-tour="clips"]',
    placement: "top",
    title: "This stream's top moments",
    body: "AutoClipper read this stream's chat and audio and ranked the moments where it went off. Each one is already cut to 9:16 and captioned.",
    // The page may still be loading its clips.
    waitMs: 8000,
  },
  {
    id: "open-first",
    target: '[data-tour-rank="1"]',
    placement: "right",
    title: "Open the #1 clip",
    body: "Click it (or press Next) to see it up close.",
    nextClicks: "[data-tile-open]",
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
    nextClicks: true,
    advanceOn: { kind: "page", matches: inEditor },
  },
  {
    id: "captions",
    target: '[data-tour="editor-captions"]',
    placement: "left",
    title: "Restyle the captions",
    body: "Open Captions to change how the words look.",
    nextClicks: true,
    advanceOn: { kind: "appears", selector: '[data-testid="caption-options"]' },
    // The editor loads the clip's video first.
    waitMs: 8000,
  },
  {
    id: "caption-colour",
    // The text colours: the first row of the caption colours.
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

const STATE_KEY = "autoclipper.sample-tour";
const SEEN_KEY = "autoclipper.sample-tour.seen";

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

/** The sample tour, over every page (mounted once in sample mode). */
export function SampleTour() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const search = searchParams.toString();
  const location = useMemo(() => ({ pathname, search }), [pathname, search]);
  const [state, dispatch] = useWalkthrough(SAMPLE_TOUR_STEPS, {
    storageKey: STATE_KEY,
  });
  const note = useSyncExternalStore(
    subscribeSampleNote,
    sampleNote,
    () => null,
  );
  const asked = new URLSearchParams(search).get("tour") === "1";
  const onResults = RESULTS_PATH.test(pathname);
  const idle = state.status === "idle";

  // The first visit to a results page starts it, and so does `?tour=1`.
  useEffect(() => {
    if (asked) dropTourParam();
    if (!onResults || !(asked || (idle && !seen()))) return;
    markSeen();
    dispatch({ type: "restart" });
  }, [asked, onResults, idle, dispatch]);

  // The banner's "Tour": start over on this stream's results (or the first sample's).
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
      if (pathname !== href || search !== "") router.push(href);
      markSeen();
      dispatch({ type: "restart" });
    }
    const listener = () => void startOver();
    window.addEventListener(SAMPLE_TOUR_EVENT, listener);
    return () => {
      cancelled = true;
      window.removeEventListener(SAMPLE_TOUR_EVENT, listener);
    };
  }, [pathname, search, router, dispatch]);

  return (
    <Walkthrough
      steps={SAMPLE_TOUR_STEPS}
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
      // The "do this in the app" note is up: the tour waits under it.
      paused={note !== null}
    />
  );
}
