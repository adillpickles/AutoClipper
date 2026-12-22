// @vitest-environment jsdom

// The highlights video keeps going after its dialog is closed (#352), against the in-browser
// mock server: the results toolbar shows it queued or rendering, then ready, and opening the
// dialog again shows the same render instead of a fresh picker.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Activity, StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { HighlightsTrips } from "@/components/highlights-trips";
import { ResultsScreen } from "@/components/results-screen";
import type { ApiClient } from "@/lib/api/client";
import {
  createMockClient,
  MOCK_RENDER_STEP_MS,
  resetMockStore,
} from "@/lib/api/mock";
import { highlightsDraft, rememberHighlightsDraft } from "@/lib/job-state";
import { startAt } from "@/test/results-page";

const state = vi.hoisted(() => ({
  client: null as ApiClient | null,
  jobId: "",
}));

vi.mock("next/navigation", async () => {
  const { useTestPathname, useTestSearchParams } =
    await import("@/test/results-page");
  return {
    useParams: () => ({ jobId: state.jobId }),
    useRouter: () => ({ push: vi.fn() }),
    usePathname: useTestPathname,
    useSearchParams: useTestSearchParams,
  };
});

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 20,
  getApiClient: () => state.client,
}));

// jsdom can't decode video, so a poster frame never arrives.
vi.mock("@/lib/clip-poster", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  clipPoster: () => new Promise<string>(() => undefined),
}));

let now = Date.UTC(2026, 11, 6, 12, 0, 0);

beforeEach(async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetMockStore();
  now = Date.UTC(2026, 11, 6, 12, 0, 0);
  state.client = createMockClient(() => now);
  // A finished analysis that asked for no automatic renders, so the only render is the user's.
  const { job } = await state.client.createJob({
    vod: "9000000352",
    outputs: { clips: false, highlights: false },
  });
  state.jobId = job.job_id;
  now += 10 * 60_000;
  startAt(`/jobs/${job.job_id}/results`);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Move the mock server's clock on; the 20 ms polls then see the render's new state. */
function advance(ms: number) {
  act(() => {
    now += ms;
  });
}

function highlightsButton() {
  return screen.findByRole(
    "button",
    { name: "Highlights video" },
    { timeout: 5000 },
  );
}

/** The highlights button's state in the toolbar, or null when it shows none. */
function toolbarState(): string | null {
  return (
    screen.queryByTestId("highlights-status")?.getAttribute("data-state") ??
    null
  );
}

/** Open the dialog from the toolbar, make the video with every moment, and let it start. */
async function startRendering(
  ui: Parameters<typeof render>[0] = <ResultsScreen />,
) {
  const view = render(ui);
  fireEvent.click(await highlightsButton());
  fireEvent.click(
    await screen.findByRole(
      "button",
      { name: "Make highlights video" },
      { timeout: 5000 },
    ),
  );
  // Past its queue slot: the render is running.
  advance(MOCK_RENDER_STEP_MS * 1.5);
  await screen.findByText("Rendering your highlights video.");
  return view;
}

function closeDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog", { name: "Highlights video" })).toBeNull();
}

it("doesn't open the picker behind another page, or later on its own", async () => {
  // Next keeps this page mounted, hidden, while the clip editor and then the Library show.
  const view = render(
    <>
      <HighlightsTrips />
      <ResultsScreen />
    </>,
  );
  await highlightsButton();
  const picker = () =>
    screen.queryByRole("dialog", { name: "Highlights video" });
  const results = window.location.pathname;
  act(() => window.history.pushState(null, "", `${results}/c001`));
  rememberHighlightsDraft(state.jobId, {
    picked: ["c001"],
    order: "chronological",
    customOrder: [],
    captionsChoice: null,
    optionsSet: false,
    optionsChoice: null,
  });
  view.rerender(
    <>
      <HighlightsTrips />
      <ResultsScreen />
    </>,
  );
  expect(picker()).toBeNull();

  act(() => window.history.pushState(null, "", "/library"));
  act(() => window.history.pushState(null, "", results));
  await highlightsButton();
  expect(picker()).toBeNull();
});

it("keeps showing a render in the toolbar after the dialog is closed, until it's ready", async () => {
  await startRendering();
  closeDialog();

  // Still rendering, with its share, on the toolbar's button.
  await waitFor(() => expect(toolbarState()).toBe("rendering"));
  expect(screen.getByTestId("highlights-status").textContent).toMatch(/\d+%/);
  // Said to screen readers once, outside the button so it keeps its name.
  expect(
    screen.getByText("Highlights video rendering").getAttribute("role"),
  ).toBe("status");

  // The render finishes on the server: the button turns ready, with the video's length.
  advance(10 * 60_000);
  await waitFor(() => expect(toolbarState()).toBe("ready"), { timeout: 3000 });
  expect(screen.getByTestId("highlights-ready").textContent).toMatch(
    /\d+:\d\d/,
  );
  expect(screen.getByRole("button", { name: "Highlights video" })).toBeTruthy();

  // Ready opens the finished video, to watch or download.
  fireEvent.click(screen.getByRole("button", { name: "Highlights video" }));
  expect(
    await screen.findByText(/The highlights video is ready/, undefined, {
      timeout: 3000,
    }),
  ).toBeTruthy();
  expect(screen.getByRole("link", { name: "Download" })).toBeTruthy();
}, 20_000);

it("shows the same render's progress when the dialog is opened again mid-render", async () => {
  const createHighlights = vi.spyOn(state.client!, "createHighlights");
  await startRendering();
  expect(createHighlights).toHaveBeenCalledTimes(1);
  closeDialog();
  await waitFor(() => expect(toolbarState()).toBe("rendering"));

  fireEvent.click(screen.getByRole("button", { name: "Highlights video" }));
  // Straight to the render's progress: no search, no picker, nothing asked for again.
  expect(
    await screen.findByText("Rendering your highlights video.", undefined, {
      timeout: 3000,
    }),
  ).toBeTruthy();
  expect(screen.queryByText(/Looking for/)).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Make highlights video" }),
  ).toBeNull();
  expect(screen.getByRole("progressbar")).toBeTruthy();
  expect(screen.getByText(/You can close this/)).toBeTruthy();
  expect(createHighlights).toHaveBeenCalledTimes(1);

  // And it finishes there too.
  advance(10 * 60_000);
  expect(
    await screen.findByText(/The highlights video is ready/, undefined, {
      timeout: 3000,
    }),
  ).toBeTruthy();
  expect(createHighlights).toHaveBeenCalledTimes(1);
}, 20_000);

it("picks a render the user started back up when the results page opens again", async () => {
  await startRendering();
  // Leave the page (say, for the clip editor) while the render runs, then come back.
  cleanup();
  render(<ResultsScreen />);
  await highlightsButton();
  await waitFor(() => expect(toolbarState()).toBe("rendering"), {
    timeout: 3000,
  });
  advance(10 * 60_000);
  await waitFor(() => expect(toolbarState()).toBe("ready"), { timeout: 3000 });
}, 20_000);

it("follows the render again when the results page is shown again after the editor, with its state kept (#352)", async () => {
  // Next keeps a page it leaves mounted but hidden (`cacheComponents`): going to Edit clip and
  // back hides the results page and shows it again, its effects cleaned up and run again.
  const page = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <ResultsScreen />
    </Activity>
  );
  const { rerender } = await startRendering(page("visible"));
  closeDialog();
  await waitFor(() => expect(toolbarState()).toBe("rendering"));

  // Off to the editor; the render finishes on the server while the results page is hidden.
  await act(async () => {
    rerender(page("hidden"));
  });
  advance(10 * 60_000);

  // Back: the toolbar picks the render up again and shows it ready, with no reload.
  await act(async () => {
    rerender(page("visible"));
  });
  await waitFor(() => expect(toolbarState()).toBe("ready"), { timeout: 3000 });
  expect(screen.getByTestId("highlights-ready").textContent).toMatch(
    /\d+:\d\d/,
  );
}, 20_000);

it("keeps following a render that's still going when the results page is shown again (#352)", async () => {
  const page = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <ResultsScreen />
    </Activity>
  );
  const getHighlights = vi.spyOn(state.client!, "getHighlights");
  const { rerender } = await startRendering(page("visible"));
  closeDialog();
  await waitFor(() => expect(toolbarState()).toBe("rendering"));

  await act(async () => {
    rerender(page("hidden"));
  });
  // Nothing polls while the page is hidden.
  const asked = getHighlights.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(getHighlights.mock.calls.length).toBe(asked);

  await act(async () => {
    rerender(page("visible"));
  });
  await waitFor(() =>
    expect(getHighlights.mock.calls.length).toBeGreaterThan(asked),
  );
  expect(toolbarState()).toBe("rendering");
  advance(10 * 60_000);
  await waitFor(() => expect(toolbarState()).toBe("ready"), { timeout: 3000 });
}, 20_000);

it("keeps the job's own highlights video on the toolbar after the editor and back under StrictMode (#352)", async () => {
  // `next dev` (the demo script) runs StrictMode, which runs effects twice when a hidden page is
  // shown again. A job that asked for a highlights video: the server queued it when the analysis
  // finished, and it's still rendering when the results page opens. The mock queues a job's
  // automatic renders only when told how many clips it makes (as the app's mock mode does).
  state.client = createMockClient(() => now, undefined, { autoExportTop: 10 });
  const { job } = await state.client.createJob({
    vod: "9000000353",
    outputs: { clips: false, highlights: true },
  });
  state.jobId = job.job_id;
  startAt(`/jobs/${job.job_id}/results`);
  // Past the analysis, then back to just after it finished.
  now += 10 * 60_000;
  const finished = await state.client.getJob(job.job_id);
  now = Date.parse(finished.finished_at!) + 100;
  const page = (mode: "visible" | "hidden") => (
    <StrictMode>
      <Activity mode={mode}>
        <ResultsScreen />
      </Activity>
    </StrictMode>
  );
  const { rerender } = render(page("visible"));

  // The dialog opens on the job's own video and follows it; then it's closed.
  fireEvent.click(await highlightsButton());
  expect(
    await screen.findByText(
      /It starts on its own|Rendering your highlights video\./,
      undefined,
      { timeout: 5000 },
    ),
  ).toBeTruthy();
  advance(MOCK_RENDER_STEP_MS * 1.5);
  await screen.findByText("Rendering your highlights video.");
  closeDialog();
  await waitFor(() => expect(toolbarState()).toBe("rendering"));

  // Edit clip, then Back while it still renders: the toolbar keeps showing it.
  await act(async () => {
    rerender(page("hidden"));
  });
  await act(async () => {
    rerender(page("visible"));
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(toolbarState()).toBe("rendering");

  // And it turns ready when the server finishes it, with no reload.
  advance(10 * 60_000);
  await waitFor(() => expect(toolbarState()).toBe("ready"), { timeout: 3000 });
}, 20_000);

it("reopens the highlights dialog from ?highlights=1 or a saved picker draft", async () => {
  startAt(`/jobs/${state.jobId}/results?highlights=1`);
  const first = render(<ResultsScreen />);
  expect(
    await screen.findByRole(
      "button",
      { name: "Make highlights video" },
      { timeout: 5000 },
    ),
  ).toBeTruthy();
  expect(new URLSearchParams(window.location.search).get("highlights")).toBe(
    null,
  );
  first.unmount();

  rememberHighlightsDraft(state.jobId, {
    picked: ["c001"],
    order: "chronological",
    customOrder: [],
    captionsChoice: false,
    optionsSet: false,
    optionsChoice: null,
  });
  startAt(`/jobs/${state.jobId}/results`);
  render(<ResultsScreen />);
  expect(
    await screen.findByRole(
      "button",
      { name: "Make highlights video" },
      { timeout: 5000 },
    ),
  ).toBeTruthy();
  // Cleared by an effect, which can run just after the dialog shows.
  await waitFor(() => expect(highlightsDraft(state.jobId)).toBeNull());
}, 20_000);
