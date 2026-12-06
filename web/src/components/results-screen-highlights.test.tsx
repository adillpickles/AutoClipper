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
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ResultsScreen } from "@/components/results-screen";
import type { ApiClient } from "@/lib/api/client";
import {
  createMockClient,
  MOCK_RENDER_STEP_MS,
  resetMockStore,
} from "@/lib/api/mock";
import { startAt } from "@/test/results-page";

const state = vi.hoisted(() => ({
  client: null as ApiClient | null,
  jobId: "",
}));

vi.mock("next/navigation", async () => {
  const { useTestSearchParams } = await import("@/test/results-page");
  return {
    useParams: () => ({ jobId: state.jobId }),
    useRouter: () => ({ push: vi.fn() }),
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
async function startRendering() {
  render(<ResultsScreen />);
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
}

function closeDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog", { name: "Highlights video" })).toBeNull();
}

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
