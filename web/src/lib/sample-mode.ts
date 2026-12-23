// Sample mode (#347): the app serves real, finished analyses read-only, with no server behind it.
// What needs a server (a new analysis, a new render, deleting, channels) opens one friendly note
// with the download link instead of failing: `blockInSample(action)` at the button, and the
// sample client's refusals (`SAMPLE_BLOCKED_CODE`) as a fallback. `SampleNote` shows it.

import { isSampleMode } from "@/lib/api/mode";

export { isSampleMode };

/**
 * Where "Download AutoClipper" goes (`NEXT_PUBLIC_DOWNLOAD_URL`, else the website's Windows and
 * Mac downloads).
 */
export const DOWNLOAD_URL =
  process.env.NEXT_PUBLIC_DOWNLOAD_URL?.trim() ||
  "https://getautoclipper.vercel.app/#get";

/** Where the sample set is served (`NEXT_PUBLIC_SAMPLE_BASE`, else `/sample`), no trailing `/`. */
export const SAMPLE_BASE = (
  process.env.NEXT_PUBLIC_SAMPLE_BASE?.trim() || "/sample"
).replace(/\/+$/, "");

/** The `ApiError.code` of a request the sample client refuses. */
export const SAMPLE_BLOCKED_CODE = "sample_mode";

/** Fired on `window` whenever the note opens, with the action as `detail` (the tour listens). */
export const SAMPLE_NOTE_EVENT = "autoclipper:sample-note";

/** Fired on `window` when the note closes. */
export const SAMPLE_NOTE_CLOSED_EVENT = "autoclipper:sample-note-closed";

/** Ask the sample tour to start over (Settings → Help → "Restart the tour"). */
export const SAMPLE_TOUR_EVENT = "autoclipper:sample-tour";

/** Start the sample tour from the beginning. */
export function startSampleTour(): void {
  window.dispatchEvent(new CustomEvent(SAMPLE_TOUR_EVENT));
}

/** Where the sample tour keeps its state for the tab (`useWalkthrough`'s `storageKey`). */
export const SAMPLE_TOUR_STATE_KEY = "autoclipper.sample-tour";

/**
 * Whether the sample tour is running. Meanwhile the pages it leads to (the clip it opens, the
 * editor) replace the current history entry instead of adding one, so browser Back leaves the
 * tour for where the visitor was before it, not back through its steps.
 */
export function sampleTourRunning(): boolean {
  if (!isSampleMode()) return false;
  try {
    const raw = window.sessionStorage.getItem(SAMPLE_TOUR_STATE_KEY);
    if (!raw) return false;
    return (JSON.parse(raw) as { status?: unknown }).status === "running";
  } catch {
    return false;
  }
}

export type SampleAction =
  | "analyze"
  | "reanalyze"
  | "export"
  | "highlights"
  | "download-all"
  | "delete"
  | "channels"
  | "settings";

export interface SampleNoteText {
  title: string;
  body: string;
}

const APP = "Download AutoClipper to do this on your own streams.";

/** What the note says for each action: one plain title and a line on why. */
export const SAMPLE_NOTES: Readonly<Record<SampleAction, SampleNoteText>> = {
  analyze: {
    title: "Analyze your own streams in the app",
    body: `This sample shows streams that were already analyzed. ${APP} It runs on your PC and reads any Twitch VOD's chat and audio.`,
  },
  reanalyze: {
    title: "Re-analyze in the app",
    body: `The sample's analyses are finished and read-only. ${APP}`,
  },
  export: {
    title: "Exports render on your PC",
    body: `In AutoClipper, Export renders your trim, layout and caption changes into a new vertical clip on your own computer. The sample has nothing behind it to render with, so its clips stay as they were made. ${APP}`,
  },
  highlights: {
    title: "Highlights videos render on your PC",
    body: `AutoClipper joins the top moments into one widescreen video on your own computer. ${APP}`,
  },
  "download-all": {
    title: "Download the clips one by one",
    body: `In the app, this zips every clip on your PC. Here, download each clip from its tile or its pop-up. ${APP}`,
  },
  delete: {
    title: "The sample is read-only",
    body: `Deleting removes analyses and their clips from your own library. ${APP}`,
  },
  channels: {
    title: "Track channels in the app",
    body: `AutoClipper can watch your favourite channels and analyze each new VOD as it appears. ${APP}`,
  },
  settings: {
    title: "Settings live in the app",
    body: `Your output folder and tools are set up on your own PC. ${APP}`,
  },
};

let open: SampleAction | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to the open note (for `useSyncExternalStore`). */
export function subscribeSampleNote(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The action whose note is open, or null. */
export function sampleNote(): SampleAction | null {
  return open;
}

/** Open the note for `action` (and tell the window, for the guided tour). */
export function openSampleNote(action: SampleAction): void {
  open = action;
  emit();
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(SAMPLE_NOTE_EVENT, { detail: action }),
    );
  }
}

/** Close the note. */
export function closeSampleNote(): void {
  if (open === null) return;
  open = null;
  emit();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SAMPLE_NOTE_CLOSED_EVENT));
  }
}

/**
 * In sample mode, open the note for `action` and return true, so the caller stops before asking
 * the server; outside sample mode, false. `if (blockInSample("delete")) return;`
 */
export function blockInSample(
  action: SampleAction,
  sample: boolean = isSampleMode(),
): boolean {
  if (!sample) return false;
  openSampleNote(action);
  return true;
}

/** Whether `error` is the sample client refusing a request that needs a server. */
export function isSampleBlocked(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "error" in error &&
    (error as { error?: { code?: unknown } }).error?.code ===
      SAMPLE_BLOCKED_CODE
  );
}
