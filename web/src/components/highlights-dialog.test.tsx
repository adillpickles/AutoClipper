// @vitest-environment jsdom

// The dialog's polling must survive the results screen's rerenders (every finished clip
// re-renders the parent, and an inline onClose used to cancel the poll loop), and must stop
// when the dialog is actually closed.
//
// Determinism (#254): the test answers each status poll itself (`controlPolls`), so a state
// such as "queued" stays on screen until the test moves on, instead of racing a real timer.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { StrictMode, useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HighlightsDialog, sequenceFor } from "@/components/highlights-dialog";
import { focusableWithin } from "@/components/ui/dialog";
import type {
  Candidate,
  CreateHighlightsRequest,
  ExportAvailability,
} from "@/lib/api/types";
import {
  highlightsDraft,
  rememberHighlightsDraft,
  rememberTrim,
  rememberedTrim,
} from "@/lib/job-state";
import { useHighlightsRender } from "@/lib/use-highlights-render";

const router = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));

const candidates: Candidate[] = [
  {
    candidate_id: "c001",
    rank: 1,
    score: 3.4,
    start_s: 118,
    end_s: 148,
    source: "both",
    n_viewer_clips: 3,
    top_signals: [],
  },
  {
    candidate_id: "c002",
    rank: 2,
    score: 2.8,
    start_s: 251.5,
    end_s: 276.5,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: [],
  },
];

const api = vi.hoisted(() => ({
  createHighlights: vi.fn(),
  getHighlights: vi.fn(),
  getJobStatuses: vi.fn(),
  resolveUrl: vi.fn((url: string) => url),
}));

// jsdom can't decode video: the player's poster frame is stubbed.
const poster = vi.hoisted(() => ({
  clipPoster: vi.fn(() => Promise.resolve("data:image/jpeg;base64,DDDD")),
}));

vi.mock("@/lib/clip-poster", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  clipPoster: poster.clipPoster,
}));

// The dialog's poll waiters, so a test can check that closing cancels the pending wait.
const waiters = vi.hoisted(
  () => [] as { cancelAll: ReturnType<typeof vi.fn> }[],
);

vi.mock("@/lib/poll", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/poll")>();
  return {
    ...actual,
    createPollWaiter: () => {
      const waiter = actual.createPollWaiter();
      const spied = { wait: waiter.wait, cancelAll: vi.fn(waiter.cancelAll) };
      waiters.push(spied);
      return spied;
    },
  };
});

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 40, // fast polls; the logic under test is the same
  getApiClient: () => api,
}));

const video = (state: string, extra: Record<string, unknown> = {}) =>
  ({
    highlights_id: "hl_1",
    job_id: "job_1",
    video_id: "9000000001",
    segments: [],
    order: "chronological",
    captions: false,
    state,
    progress: null,
    error: null,
    download_url: null,
    duration_s: null,
    created_at: "2026-11-04T12:00:00Z",
    started_at: null,
    updated_at: "2026-11-04T12:00:00Z",
    finished_at: null,
    ...extra,
  }) as const;

/**
 * Hold every `getHighlights` call until the test answers it. Returns `answer(video)`, which
 * waits for the next poll to be asked, then resolves it inside `act`.
 */
function controlPolls() {
  const pending: ((value: unknown) => void)[] = [];
  api.getHighlights.mockImplementation(
    () => new Promise((resolve) => pending.push(resolve)),
  );
  return async (value: unknown) => {
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0), {
      timeout: 5000,
    });
    const resolve = pending.shift()!;
    await act(async () => {
      resolve(value);
    });
  };
}

const dialog = (onClose: () => void) => (
  <HighlightsDialog
    jobId="job_1"
    videoId="9000000001"
    vodDurationS={360}
    candidates={candidates}
    onClose={onClose}
  />
);

describe("HighlightsDialog", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    waiters.length = 0;
    router.push.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    api.getHighlights.mockReset();
  });

  it("keeps polling through its parent's rerenders and finishes", async () => {
    api.createHighlights.mockResolvedValue({
      highlights: video("queued"),
      created: true,
    });
    const answerPoll = controlPolls();

    const { rerender } = render(dialog(() => undefined));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await screen.findByText(/It starts on its own/);

    // Every finished clip re-renders the results screen with a fresh onClose: the polling
    // must survive these rerenders (#72's review round).
    rerender(dialog(() => undefined));
    rerender(dialog(() => undefined));

    await answerPoll(
      video("running", {
        progress: {
          stage: "rendering",
          stage_index: 3,
          stage_count: 3,
          stage_fraction: 0.5,
          message: "Rendering the highlights video",
        },
      }),
    );
    expect(
      await screen.findByText("Rendering the highlights video", {
        selector: '[data-testid="highlights-step"]',
      }),
    ).toBeTruthy();
    rerender(dialog(() => undefined));
    await answerPoll(
      video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 77,
      }),
    );

    expect(
      await screen.findByText(/The highlights video is ready/),
    ).toBeTruthy();
    expect(api.getHighlights).toHaveBeenCalled();
    const download = screen.getByRole("link", { name: "Download" });
    expect(download.getAttribute("download")).toBe(
      "9000000001_unknown-date_highlights.mp4",
    );
    expect(download.getAttribute("href")).toBe("/mock-media/highlights.mp4");
  });

  it("uses server filename when provided on finished highlights video", async () => {
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        filename: "user_001_2026-10-12_highlights.mp4",
        duration_s: 52,
      }),
      created: true,
    });

    render(dialog(() => undefined));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );

    await screen.findByText(/The highlights video is ready/);
    const download = screen.getByRole("link", { name: "Download" });
    expect(download.getAttribute("download")).toBe(
      "user_001_2026-10-12_highlights.mp4",
    );
  });

  it("stops polling once it is closed", async () => {
    api.createHighlights.mockResolvedValue({
      highlights: video("queued"),
      created: true,
    });
    const answerPoll = controlPolls();

    const { rerender, unmount } = render(dialog(() => undefined));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await screen.findByText(/It starts on its own/);
    rerender(dialog(() => undefined));
    await answerPoll(
      video("running", {
        progress: {
          stage: "obtaining_media",
          stage_index: 1,
          stage_count: 3,
          stage_fraction: null,
          message: "Getting the video",
        },
      }),
    );
    // The stage list always names every stage, so look for the current step's description.
    expect(
      await screen.findByText("Getting the video", {
        selector: '[data-testid="highlights-step"]',
      }),
    ).toBeTruthy();
    const [waiter] = waiters;
    expect(waiter.cancelAll).not.toHaveBeenCalled();
    unmount();

    // Closing cancels the pending wait (#254), so no poll runs after it.
    expect(waiter.cancelAll).toHaveBeenCalledTimes(1);
    const calls = api.getHighlights.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(api.getHighlights.mock.calls.length).toBe(calls); // no further polls
  });

  it("initializes moments from shared saved trims and submits them", async () => {
    rememberTrim("job_1", "c001", { start_s: 112.5, end_s: 151 });
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 63.5,
      }),
      created: true,
    });

    render(dialog(() => undefined));

    const start1 = screen.getByLabelText(
      "Start of moment #1",
    ) as HTMLInputElement;
    const end1 = screen.getByLabelText("End of moment #1") as HTMLInputElement;
    expect(start1.value).toBe("1:52");
    expect(end1.value).toBe("2:31");
    expect(screen.getByText("Trimmed")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await screen.findByText(/The highlights video is ready/);
    expect(api.createHighlights).toHaveBeenCalledWith({
      job_id: "job_1",
      segments: [
        { candidate_id: "c001", start_s: 112.5, end_s: 151 },
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
      ],
      order: "chronological",
      captions: false,
    });
  });

  it("shows the step rail and the whole-render bar with the measured percentage", async () => {
    let resolveNextPoll: ((value: unknown) => void) | null = null;
    api.createHighlights.mockResolvedValue({
      highlights: video("queued"),
      created: true,
    });
    api.getHighlights.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveNextPoll = resolve;
        }),
    );

    render(dialog(() => undefined));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );

    // Queued: the quiet steps, no bar yet.
    expect(await screen.findByText(/It starts on its own/)).toBeTruthy();
    const steps = screen.getByRole("list", { name: "Highlights steps" });
    expect(steps.querySelectorAll('[aria-current="step"]')).toHaveLength(0);
    expect(screen.queryByRole("progressbar")).toBeNull();

    // Wait for first poll to start, then advance to running (rendering with fraction).
    await vi.waitFor(() => expect(resolveNextPoll).not.toBeNull());
    const finishPoll = resolveNextPoll!;
    resolveNextPoll = null;
    finishPoll(
      video("running", {
        progress: {
          stage: "rendering",
          stage_index: 3,
          stage_count: 3,
          stage_fraction: 0.65,
          message: "Rendering the highlights video",
        },
      }),
    );

    // The plain rail names the current stage, and the header says it's rendering.
    expect(
      await screen.findByText("Rendering the highlights video", {
        selector: '[data-testid="highlights-step"]',
      }),
    ).toBeTruthy();
    expect(screen.getByText("Rendering your highlights video.")).toBeTruthy();
    expect(screen.getByText("Highlights video progress")).toBeTruthy();
    expect(screen.getByText("Video")).toBeTruthy();
    expect(screen.getByText("Captions")).toBeTruthy();
    expect(screen.getByText("Render")).toBeTruthy();
    // The whole render's share, as the results toolbar shows it (#352): two steps done and 65%
    // of the third is (2 + 0.65) / 3.
    const bar = screen.getByRole("progressbar", {
      name: "Highlights video progress",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("88");
    expect(screen.getByText("88%")).toBeTruthy();
  });

  it("ignores saved trims outside current export bounds and picks up late-arriving initialTrims", () => {
    const { rerender } = render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        initialTrims={{ c001: { start_s: 50, end_s: 148 } }}
        exportBounds={{
          c001: {
            status: "available",
            reason: null,
            message: null,
            min_start_s: 88,
            max_end_s: 178,
            max_duration_s: 90,
            layouts: ["center_crop"],
          },
        }}
        onClose={() => undefined}
      />,
    );

    // Out-of-bounds saved trim (start 50 < min_start_s 88) falls back to candidate bounds (118..148).
    const start1 = screen.getByLabelText(
      "Start of moment #1",
    ) as HTMLInputElement;
    expect(start1.value).toBe("1:58");

    // When a remembered export trim arrives after the dialog opened, untouched rows update.
    rerender(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        initialTrims={{ c001: { start_s: 112, end_s: 148 } }}
        exportBounds={{
          c001: {
            status: "available",
            reason: null,
            message: null,
            min_start_s: 88,
            max_end_s: 178,
            max_duration_s: 90,
            layouts: ["center_crop"],
          },
        }}
        onClose={() => undefined}
      />,
    );
    expect(start1.value).toBe("1:52");
  });
});

describe("HighlightsDialog editing clips", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    router.push.mockReset();
    api.getHighlights.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("keeps the trim of a moment that was trimmed and then unticked", () => {
    render(dialog(vi.fn()));

    const end2 = screen.getByLabelText("End of moment #2") as HTMLInputElement;
    fireEvent.change(end2, { target: { value: "4:40" } });
    fireEvent.blur(end2);
    fireEvent.click(screen.getAllByRole("checkbox")[1]);
    fireEvent.click(screen.getByRole("button", { name: "Edit clips" }));
    cleanup();
    render(dialog(vi.fn()));

    expect(
      (screen.getByLabelText("End of moment #2") as HTMLInputElement).value,
    ).toBe("4:40");
  });

  it("saves the draft and picked trims, then opens the editor on the first pick in play order", () => {
    rememberTrim("job_1", "c001", { start_s: 112.5, end_s: 151 });
    const onClose = vi.fn();
    render(dialog(onClose));

    // Move the second moment before the first: Custom order, positions kept as a list.
    const playOrder = screen.getByRole("list", { name: "Play order" });
    fireEvent.keyDown(playOrder.children[1], { key: "ArrowLeft" });
    fireEvent.click(screen.getByRole("button", { name: "Edit clips" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledTimes(1);
    const url = new URL(router.push.mock.calls[0][0] as string, "http://x");
    expect(url.pathname).toBe("/jobs/job_1/results/c002");
    expect(url.searchParams.get("from")).toBe("highlights");
    expect(url.searchParams.get("clips")).toBe("c002,c001");
    expect(rememberedTrim("job_1", "c001")).toEqual({
      start_s: 112.5,
      end_s: 151,
    });
    expect(highlightsDraft("job_1")).toMatchObject({
      picked: ["c002", "c001"],
      order: "custom",
      customOrder: ["c002", "c001"],
    });
  });

  it("restores the draft and fresh editor trims, and clears the draft", () => {
    rememberHighlightsDraft("job_1", {
      picked: ["c002", "c001"],
      order: "custom",
      customOrder: ["c002", "c001", "c002"],
      captionsChoice: true,
      optionsSet: true,
      optionsChoice: {
        text_color: "#4ADE80",
        stroke_color: null,
        highlight_color: null,
        placement: "top",
      },
    });
    rememberTrim("job_1", "c001", { start_s: 112.5, end_s: 151 });

    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        // Stale trims from before the editor trip must lose to the saved remembered trim.
        initialTrims={{ c001: { start_s: 118, end_s: 148 } }}
        onClose={() => undefined}
      />,
    );

    const start1 = screen.getByLabelText(
      "Start of moment #1",
    ) as HTMLInputElement;
    const end1 = screen.getByLabelText("End of moment #1") as HTMLInputElement;
    expect(start1.value).toBe("1:52");
    expect(end1.value).toBe("2:31");
    expect(
      screen
        .getByRole("radio", { name: "Custom" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      (screen.getByRole("switch") as HTMLInputElement).getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    expect(highlightsDraft("job_1")).toBeNull();
  });

  it("shows the edited picks, not an earlier finished video, on the way back", () => {
    rememberHighlightsDraft("job_1", {
      picked: ["c001"],
      order: "chronological",
      customOrder: [],
      captionsChoice: null,
      optionsSet: false,
      optionsChoice: null,
    });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        findLatest
        onClose={() => undefined}
      />,
    );
    expect(screen.queryByText(/Looking for/)).toBeNull();
    const ticked = screen
      .getAllByRole("checkbox")
      .filter((box) => (box as HTMLInputElement).checked);
    expect(ticked).toHaveLength(1);
  });

  it("starts with only the best moments that fit in 15 minutes ticked", () => {
    const long = Array.from({ length: 12 }, (_, i) => ({
      ...candidates[0],
      candidate_id: `c${i + 1}`,
      rank: i + 1,
      start_s: i * 100,
      end_s: i * 100 + 90,
    }));
    render(
      <HighlightsDialog
        jobId="job_long"
        videoId="9000000001"
        vodDurationS={3600}
        candidates={long}
        onClose={() => undefined}
      />,
    );
    const ticked = screen
      .getAllByRole("checkbox")
      .filter((box) => (box as HTMLInputElement).checked);
    expect(ticked).toHaveLength(10);
  });

  it("disables Edit clips when no moment is ticked", () => {
    render(dialog(() => undefined));
    for (const checkbox of screen.getAllByRole("checkbox")) {
      fireEvent.click(checkbox);
    }
    expect(
      (
        screen.getByRole("button", {
          name: "Edit clips",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});

describe("sequenceFor", () => {
  afterEach(() => {
    cleanup();
  });

  const trims = {
    c001: { checked: true, start_s: 118, end_s: 148 },
    c002: { checked: true, start_s: 40, end_s: 62 },
    c003: { checked: false, start_s: 300, end_s: 320 },
  };
  const three: Candidate[] = [
    { ...candidates[0], candidate_id: "c001", rank: 1 },
    { ...candidates[0], candidate_id: "c002", rank: 2 },
    { ...candidates[0], candidate_id: "c003", rank: 3 },
  ];

  it("plays ticked moments in stream order or best first", () => {
    expect(
      sequenceFor(three, trims, "chronological").map((s) => s.candidate_id),
    ).toEqual(["c002", "c001"]);
    expect(sequenceFor(three, trims, "rank").map((s) => s.rank)).toEqual([
      1, 2,
    ]);
  });

  it("never reports a negative length for a half-typed trim", () => {
    const sequence = sequenceFor(
      three,
      { ...trims, c001: { checked: true, start_s: 150, end_s: 148 } },
      "rank",
    );
    expect(sequence[0].duration_s).toBe(0);
  });

  it("shows the play order and keeps the primary action first", () => {
    render(
      <HighlightsDialog
        jobId="job_seq"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        onClose={() => undefined}
      />,
    );
    const order = screen.getByRole("list", { name: "Play order" });
    expect(order.children.length).toBe(candidates.length);
    const dialog = screen.getByRole("dialog");
    // The order toggle's segments and the captions switch are settings, and the (i) tips
    // explain; none of them are actions.
    const actions = Array.from(
      dialog.querySelectorAll(
        'button:not([aria-label="Close"]):not([role="radio"]):not([role="switch"]):not([aria-label^="About "])',
      ),
    );
    expect(actions.map((action) => action.textContent)).toEqual([
      "Edit clips",
      "Make highlights video",
    ]);
    fireEvent.click(screen.getByRole("radio", { name: "Best first" }));
    expect(order.firstElementChild?.textContent).toContain("#1");
  });
});

describe("HighlightsDialog focus", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    api.getHighlights.mockReset();
  });

  // Focus moves in a layout effect, in the same commit as the new stage (#254), so these
  // checks hold as soon as the new stage is on screen.
  it("keeps focus inside the dialog when a stage replaces the focused control", async () => {
    api.createHighlights.mockResolvedValue({
      highlights: video("queued"),
      created: true,
    });
    const answerPoll = controlPolls();
    render(
      <div>
        <button type="button">Outside</button>
        {dialog(() => undefined)}
      </div>,
    );
    const panel = screen.getByRole("dialog");
    // Focus that lands outside the panel is pulled back in.
    screen.getByRole("button", { name: "Outside" }).focus();
    expect(panel.contains(document.activeElement)).toBe(true);

    const make = screen.getByRole("button", { name: "Make highlights video" });
    make.focus();
    fireEvent.click(make);

    // The button is gone; focus moved into the dialog instead of falling to <body>.
    await screen.findByText(/It starts on its own/);
    expect(panel.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
    expect(panel.contains(document.activeElement)).toBe(true);

    // When the video is ready, Download takes focus.
    await answerPoll(
      video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 77,
      }),
    );
    await screen.findByText(/The highlights video is ready/);
    const download = screen.getByRole("link", { name: "Download" });
    expect(document.activeElement).toBe(download);
  });

  it("plays the finished video in the dialog, with a poster frame, inside the focus trap", async () => {
    api.createHighlights.mockResolvedValue({
      highlights: video("queued"),
      created: true,
    });
    api.getHighlights.mockResolvedValue(
      video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 77,
      }),
    );
    render(dialog(() => undefined));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await screen.findByText(/The highlights video is ready/);

    // A 16:9 player with native controls, a sharp poster grabbed from inside the video and
    // Download / Share / Back still there.
    const player = screen.getByLabelText("Highlights video", {
      selector: "video",
    }) as HTMLVideoElement;
    expect(player.tagName).toBe("VIDEO");
    expect(player.getAttribute("src")).toBe("/mock-media/highlights.mp4");
    expect(player.hasAttribute("controls")).toBe(true);
    expect(player.parentElement?.className).toContain("aspect-video");
    // The poster is asked for from an effect, which can land just after the render.
    await vi.waitFor(() =>
      expect(poster.clipPoster).toHaveBeenCalledWith(
        "/mock-media/highlights.mp4",
        { width: 960 },
      ),
    );
    await vi.waitFor(() =>
      expect(player.getAttribute("poster")).toBe("data:image/jpeg;base64,DDDD"),
    );
    expect(screen.getByRole("link", { name: "Download" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /share/i })).toBeTruthy();
    // The dialog's close button goes back; the finished state doesn't repeat it.
    expect(
      screen.queryByRole("button", { name: "Back to the results" }),
    ).toBeNull();

    // Download keeps the initial focus, and the player is in the trap's Tab order, before it
    // (browsers make `video[controls]` a Tab stop; jsdom doesn't move focus, so check the order).
    const download = screen.getByRole("link", { name: "Download" });
    expect(document.activeElement).toBe(download);
    const order = focusableWithin(screen.getByRole("dialog"));
    expect(order).toContain(player);
    expect(order.indexOf(player)).toBeLessThan(order.indexOf(download));
  });

  it("focuses Try again when the render fails", async () => {
    api.createHighlights.mockRejectedValue(new Error("offline"));
    render(dialog(() => undefined));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(document.activeElement).toBe(retry);
  });
});

describe("HighlightsDialog with the job's automatic video (#268)", () => {
  // The job's automatic request for `candidates`: their own bounds in stream order, uncaptioned.
  const automaticVideo = video("done", {
    highlights_id: "hl_auto",
    segments: [
      { candidate_id: "c001", start_s: 118, end_s: 148 },
      { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
    ],
    download_url: "/mock-media/highlights.mp4",
    duration_s: 55,
  });

  beforeEach(() => {
    window.localStorage.clear();
    api.getJobStatuses.mockResolvedValue([
      {
        job_id: "job_1",
        highlights: [
          {
            render_id: "hl_auto",
            kind: "highlights",
            candidate_id: null,
            state: "done",
            file_available: true,
            download_url: "/mock-media/highlights.mp4",
            duration_s: 55,
            created_at: "2026-11-04T12:00:00Z",
            finished_at: "2026-11-04T12:00:09Z",
          },
        ],
      },
    ]);
    api.getHighlights.mockResolvedValue(automaticVideo);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    api.getHighlights.mockReset();
  });

  const automatic = { captions: false, caption_style: null, highlights: true };

  it("opens on the video under StrictMode, as `next dev` runs it", async () => {
    render(
      <StrictMode>
        <HighlightsDialog
          jobId="job_1"
          videoId="9000000001"
          vodDurationS={360}
          candidates={candidates}
          automatic={automatic}
          onClose={() => undefined}
        />
      </StrictMode>,
    );

    expect(
      await screen.findByText(/The highlights video is ready \(0:55\)/),
    ).toBeTruthy();
    expect(api.getHighlights).toHaveBeenCalledWith("hl_auto");
    expect(api.createHighlights).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Make a different one" }),
    ).toBeTruthy();
  });

  it("starts picking when the job's video isn't there", async () => {
    api.getHighlights.mockResolvedValue({
      ...automaticVideo,
      segments: automaticVideo.segments.slice(0, 1),
    });

    render(
      <StrictMode>
        <HighlightsDialog
          jobId="job_1"
          videoId="9000000001"
          vodDurationS={360}
          candidates={candidates}
          automatic={automatic}
          onClose={() => undefined}
        />
      </StrictMode>,
    );

    expect(
      await screen.findByRole("button", { name: "Make highlights video" }),
    ).toBeTruthy();
    expect(api.getHighlights).toHaveBeenCalled();
    expect(screen.queryByText(/The highlights video is ready/)).toBeNull();
  });

  it("shows a quiet looking state, not the picker, while it looks", async () => {
    let answer: (value: unknown) => void = () => undefined;
    api.getJobStatuses.mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={automatic}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByRole("status").textContent).toContain(
      "Looking for this analysis's highlights video",
    );
    expect(
      screen.queryByRole("button", { name: "Make highlights video" }),
    ).toBeNull();
    expect(screen.queryByRole("list", { name: "Play order" })).toBeNull();

    // Nothing made yet: the picker, never having flashed before.
    await act(async () => answer([{ job_id: "job_1", highlights: [] }]));
    expect(
      await screen.findByRole("button", { name: "Make highlights video" }),
    ).toBeTruthy();
    expect(screen.queryByText(/Looking for/)).toBeNull();
  });

  it("reopens on the newest video made here when asked to find it (the results page)", async () => {
    api.getHighlights.mockResolvedValue({
      ...automaticVideo,
      highlights_id: "hl_made_here",
      segments: automaticVideo.segments.slice(0, 1),
    });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={{ ...automatic, highlights: false }}
        findLatest
        onClose={() => undefined}
      />,
    );

    expect(
      await screen.findByText(/The highlights video is ready/),
    ).toBeTruthy();
    expect(api.createHighlights).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Make a different one" }),
    );
    expect(
      screen.getByRole("button", { name: "Make highlights video" }),
    ).toBeTruthy();
  });

  it("goes straight to the picker when the job didn't ask for a video", () => {
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={{ ...automatic, highlights: false }}
        onClose={() => undefined}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Make highlights video" }),
    ).toBeTruthy();
    expect(api.getJobStatuses).not.toHaveBeenCalled();
  });

  // Every export unavailable (the VOD's file is gone, say): the job couldn't make a video.
  const unavailable: ExportAvailability = {
    status: "unavailable",
    reason: "source_unavailable",
    message: "The video file is gone.",
    min_start_s: null,
    max_end_s: null,
    max_duration_s: null,
    layouts: [],
  };
  const noExports: Record<string, ExportAvailability> = {
    c001: unavailable,
    c002: unavailable,
  };

  it("shows the picker, not a search that never ends, when no moment can be exported", () => {
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        exportBounds={noExports}
        automatic={automatic}
        onClose={() => undefined}
      />,
    );
    expect(screen.queryByText(/Looking for/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Make highlights video" }),
    ).toBeTruthy();
    expect(api.getJobStatuses).not.toHaveBeenCalled();
  });

  // A video the user made after the job's own: one moment, best first, captioned.
  const mine = video("queued", {
    highlights_id: "hl_mine",
    segments: [{ candidate_id: "c001", start_s: 120, end_s: 142 }],
    order: "rank",
    captions: true,
    created_at: "2026-11-04T12:05:00Z",
  });
  const listing = (
    ...entries: { id: string; state: string; automatic: boolean; at: string }[]
  ) => [
    {
      job_id: "job_1",
      highlights: entries.map((entry) => ({
        render_id: entry.id,
        kind: "highlights",
        candidate_id: null,
        state: entry.state,
        file_available: entry.state === "done",
        download_url: null,
        duration_s: null,
        created_at: entry.at,
        finished_at: null,
        automatic: entry.automatic,
      })),
    },
  ];
  const byId = (videos: Record<string, unknown>) => (id: string) =>
    Promise.resolve(videos[id]);

  it("reopens on a video the user made after the job's own, not the older automatic one", async () => {
    api.getJobStatuses.mockResolvedValue(
      listing(
        {
          id: "hl_auto",
          state: "done",
          automatic: true,
          at: "2026-11-04T12:00:00Z",
        },
        {
          id: "hl_mine",
          state: "done",
          automatic: false,
          at: "2026-11-04T12:05:00Z",
        },
      ),
    );
    api.getHighlights.mockImplementation(
      byId({
        hl_auto: automaticVideo,
        hl_mine: {
          ...mine,
          state: "done",
          download_url: "/m.mp4",
          duration_s: 22,
        },
      }),
    );
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={automatic}
        findLatest
        onClose={() => undefined}
      />,
    );

    expect(
      await screen.findByText(/The highlights video is ready \(0:22/),
    ).toBeTruthy();
    expect(api.createHighlights).not.toHaveBeenCalled();
  });

  it("falls back to the job's own video, still moving a waiting one up the queue", async () => {
    api.getJobStatuses.mockResolvedValue(
      listing({
        id: "hl_auto",
        state: "queued",
        automatic: true,
        at: "2026-11-04T12:00:00Z",
      }),
    );
    api.getHighlights.mockResolvedValue({ ...automaticVideo, state: "queued" });
    api.createHighlights.mockResolvedValue({ highlights: automaticVideo });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={automatic}
        findLatest
        onClose={() => undefined}
      />,
    );

    expect(
      await screen.findByText(/The highlights video is ready \(0:55\)/),
    ).toBeTruthy();
    expect(api.createHighlights).toHaveBeenCalledTimes(1);
    expect(api.createHighlights.mock.calls[0][0].segments).toHaveLength(2);
  });

  it("retries and adjusts a reopened video as it was asked for, not the picker's defaults", async () => {
    api.getJobStatuses.mockResolvedValue(
      listing({
        id: "hl_mine",
        state: "queued",
        automatic: false,
        at: "2026-11-04T12:05:00Z",
      }),
    );
    // Found waiting, then gone before its next poll.
    api.getHighlights.mockResolvedValueOnce(mine).mockResolvedValue({
      ...mine,
      state: "failed",
      error: { code: "highlights_not_found", message: "It went away." },
    });
    api.createHighlights.mockResolvedValue({
      highlights: {
        ...mine,
        state: "done",
        download_url: "/m.mp4",
        duration_s: 22,
      },
    });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={{ ...automatic, highlights: false }}
        findLatest
        onClose={() => undefined}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText(/The highlights video is ready/);
    expect(api.createHighlights).toHaveBeenCalledWith({
      job_id: "job_1",
      segments: [{ candidate_id: "c001", start_s: 120, end_s: 142 }],
      order: "rank",
      captions: true,
    });
  });

  it("opens the picker on the failed video's own moments, order and captions", async () => {
    api.getJobStatuses.mockResolvedValue(
      listing({
        id: "hl_mine",
        state: "queued",
        automatic: false,
        at: "2026-11-04T12:05:00Z",
      }),
    );
    api.getHighlights
      .mockResolvedValueOnce(mine)
      .mockResolvedValue({ ...mine, state: "failed", error: null });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={{ ...automatic, highlights: false }}
        findLatest
        onClose={() => undefined}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Adjust the moments" }),
    );
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);
    expect(
      (screen.getByLabelText("Start of moment #1") as HTMLInputElement).value,
    ).toBe("2:00");
    expect(
      screen
        .getByRole("radio", { name: "Best first" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen
        .getByRole("switch", { name: "Burn in captions" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("still shows a finished video once the stream's video is gone, and makes no new one", async () => {
    api.getJobStatuses.mockResolvedValue(
      listing({
        id: "hl_auto",
        state: "done",
        automatic: true,
        at: "2026-11-04T12:00:00Z",
      }),
    );
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        exportBounds={noExports}
        automatic={automatic}
        findLatest
        onClose={() => undefined}
      />,
    );

    expect(
      await screen.findByText(/The highlights video is ready \(0:55\)/),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Make a different one" }),
    );
    expect(screen.getByText(/stream's video isn't available/)).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Make highlights video",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("stops looking when the exports turn out to be unavailable", async () => {
    // The lookup never answers: only the bounds arriving can end the looking state.
    api.getJobStatuses.mockImplementation(() => new Promise(() => undefined));
    const props = {
      jobId: "job_1",
      videoId: "9000000001",
      vodDurationS: 360,
      candidates,
      automatic,
      onClose: () => undefined,
    };
    const { rerender } = render(<HighlightsDialog {...props} />);
    expect(screen.getByText(/Looking for/)).toBeTruthy();

    rerender(<HighlightsDialog {...props} exportBounds={noExports} />);
    expect(screen.queryByText(/Looking for/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Make highlights video" }),
    ).toBeTruthy();
  });
});

describe("HighlightsDialog trims and play order", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function renderPicker() {
    window.localStorage.clear();
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={4000}
        candidates={[
          { ...candidates[0], start_s: 2701.22, end_s: 2731.5 },
          { ...candidates[1], start_s: 3625, end_s: 3655 },
        ]}
        onClose={() => undefined}
      />,
    );
  }

  it("shows trims as VOD times and accepts h:mm:ss, m:ss or seconds", async () => {
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 60,
      }),
      created: true,
    });
    renderPicker();

    const start1 = screen.getByLabelText(
      "Start of moment #1",
    ) as HTMLInputElement;
    const end2 = screen.getByLabelText("End of moment #2") as HTMLInputElement;
    // Never raw seconds ("2701.22", "3655").
    expect(start1.value).toBe("45:01");
    expect(end2.value).toBe("1:00:55");

    // m:ss with decimals, applied when the field is left.
    fireEvent.focus(start1);
    fireEvent.change(start1, { target: { value: "45:05.5" } });
    fireEvent.blur(start1);
    expect(start1.value).toBe("45:05");
    expect(screen.getByText("Trimmed")).toBeTruthy();

    // Plain seconds, applied with Enter.
    const start2 = screen.getByLabelText(
      "Start of moment #2",
    ) as HTMLInputElement;
    fireEvent.change(start2, { target: { value: "3630" } });
    fireEvent.keyDown(start2, { key: "Enter" });
    expect(start2.value).toBe("1:00:30");

    // Something that isn't a time is marked on Enter, then put back when the field is left.
    fireEvent.change(end2, { target: { value: "soon" } });
    fireEvent.keyDown(end2, { key: "Enter" });
    expect(end2.getAttribute("aria-invalid")).toBe("true");
    fireEvent.blur(end2);
    expect(end2.value).toBe("1:00:55");
    expect(end2.getAttribute("aria-invalid")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await screen.findByText(/The highlights video is ready/);
    expect(api.createHighlights).toHaveBeenCalledWith(
      expect.objectContaining({
        segments: [
          { candidate_id: "c001", start_s: 2705.5, end_s: 2731.5 },
          { candidate_id: "c002", start_s: 3630, end_s: 3655 },
        ],
      }),
    );
  });

  it("keeps a moment's exact time when its shown value is typed back", () => {
    renderPicker();
    const start1 = screen.getByLabelText(
      "Start of moment #1",
    ) as HTMLInputElement;
    fireEvent.change(start1, { target: { value: "45:01" } });
    fireEvent.blur(start1);
    expect(screen.queryByText("Trimmed")).toBeNull();
  });

  it("names the play order with ordinals throughout", () => {
    window.localStorage.clear();
    const ten: Candidate[] = Array.from({ length: 10 }, (_, index) => ({
      ...candidates[0],
      candidate_id: `c${index + 1}`,
      rank: index + 1,
      start_s: 10 + index * 30,
      end_s: 30 + index * 30,
    }));
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={400}
        candidates={ten}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("Plays 1st")).toBeTruthy();
    expect(screen.getByText("Plays 3rd")).toBeTruthy();
    expect(screen.getByText("Plays 10th")).toBeTruthy();
    expect(screen.queryByText(/Plays #/)).toBeNull();
    const order = screen.getByRole("list", { name: "Play order" });
    expect(order.lastElementChild?.getAttribute("aria-label")).toBe(
      "10th: moment #10, 0:20",
    );
  });
});

describe("HighlightsDialog caption colours", () => {
  const options = {
    text_color: "#4ADE80",
    stroke_color: null,
    highlight_color: null,
    placement: "top" as const,
  };
  const automatic = {
    captions: true,
    caption_style: "bold" as const,
    caption_options: options,
    highlights: false,
  };

  beforeEach(() => {
    window.localStorage.clear();
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 55,
      }),
      created: false,
    });
    api.getHighlights.mockResolvedValue(
      video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 55,
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    api.getHighlights.mockReset();
  });

  function renderDialog() {
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={automatic}
        onClose={() => undefined}
      />,
    );
    return screen.getByRole("group", {
      name: "Caption colours and placement",
    });
  }

  it("starts from the job's colours and sends them, so the default request is its automatic video's", async () => {
    const colours = renderDialog();
    expect(
      within(within(colours).getByRole("radiogroup", { name: "Text" }))
        .getByRole("radio", { name: "Green" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(colours)
        .getByRole("radio", { name: "Top" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await vi.waitFor(() => expect(api.createHighlights).toHaveBeenCalled());
    expect(api.createHighlights.mock.calls[0][0]).toMatchObject({
      captions: true,
      caption_style: "bold",
      caption_options: options,
    });
  });

  it("sends the colours and placement picked, and none with captions off", async () => {
    const colours = renderDialog();
    fireEvent.click(
      within(
        within(colours).getByRole("radiogroup", { name: "Text" }),
      ).getByRole("radio", { name: "Pink" }),
    );
    fireEvent.click(within(colours).getByRole("radio", { name: "Middle" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await vi.waitFor(() => expect(api.createHighlights).toHaveBeenCalled());
    expect(api.createHighlights.mock.calls[0][0].caption_options).toEqual({
      ...options,
      text_color: "#F472B6",
      placement: "center",
    });
    cleanup();
    vi.clearAllMocks();

    renderDialog();
    fireEvent.click(screen.getByRole("switch", { name: "Burn in captions" }));
    expect(
      screen.queryByRole("group", { name: "Caption colours and placement" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await vi.waitFor(() => expect(api.createHighlights).toHaveBeenCalled());
    const request = api.createHighlights.mock.calls[0][0];
    expect(request.captions).toBe(false);
    expect(request).not.toHaveProperty("caption_options");
  });

  it("sends the dragged caption height with the highlights video", async () => {
    renderDialog();
    const preview = screen.getByRole("slider", { name: "Caption position" });
    vi.spyOn(preview, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.pointerDown(preview, { button: 0, clientY: 70, pointerId: 1 });
    fireEvent.pointerMove(preview, { clientY: 30, pointerId: 1 });
    fireEvent.pointerUp(preview, { clientY: 30, pointerId: 1 });
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await vi.waitFor(() => expect(api.createHighlights).toHaveBeenCalled());
    expect(api.createHighlights.mock.calls[0][0].caption_options).toEqual({
      text_color: "#4ADE80",
      stroke_color: null,
      highlight_color: null,
      placement: null,
      placement_y: 0.3,
    });
  });
});

describe("HighlightsDialog play order, retry and caption spot", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    api.getHighlights.mockReset();
  });

  it("moves a tile with the arrow keys, shows Custom only then, and renders that order", async () => {
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 55,
      }),
      created: true,
    });
    render(dialog(() => undefined));
    const strip = () => screen.getByRole("list", { name: "Play order" });
    expect(screen.queryByRole("radio", { name: "Custom" })).toBeNull();

    const second = strip().children[1] as HTMLElement;
    expect(second.getAttribute("aria-label")).toBe("2nd: moment #2, 0:25");
    second.focus();
    fireEvent.keyDown(second, { key: "ArrowLeft" });
    expect(
      screen
        .getByRole("radio", { name: "Custom" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(strip().children[0].getAttribute("aria-label")).toBe(
      "1st: moment #2, 0:25",
    );
    expect(strip().children[1].getAttribute("aria-label")).toBe(
      "2nd: moment #1, 0:30",
    );
    // Focus stays on the moved tile, and the move is announced.
    expect(document.activeElement).toBe(strip().children[0]);
    expect(screen.getByText("Moved moment #2 to 1st place.")).toBeTruthy();
    const rows = screen.getAllByTestId("highlights-moment");
    expect(within(rows[1]).getByText("Plays 1st")).toBeTruthy();
    expect(within(rows[0]).getByText("Plays 2nd")).toBeTruthy();

    // Stream order re-sorts and hides Custom again.
    fireEvent.click(screen.getByRole("radio", { name: "Stream order" }));
    expect(screen.queryByRole("radio", { name: "Custom" })).toBeNull();
    expect(strip().children[0].getAttribute("aria-label")).toBe(
      "1st: moment #1, 0:30",
    );

    // Move again and make the video: the segments are sent in that order as custom.
    fireEvent.keyDown(strip().children[1], { key: "ArrowLeft" });
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await vi.waitFor(() => expect(api.createHighlights).toHaveBeenCalled());
    expect(api.createHighlights.mock.calls[0][0]).toMatchObject({
      order: "custom",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
      ],
    });
  });

  it("reorders a tile by dragging it left or right", () => {
    render(dialog(() => undefined));
    const strip = () => screen.getByRole("list", { name: "Play order" });
    const tiles = Array.from(strip().children) as HTMLElement[];
    tiles.forEach((tile, index) => {
      vi.spyOn(tile, "getBoundingClientRect").mockReturnValue({
        left: index * 100,
        top: 0,
        width: 100,
        height: 40,
        right: index * 100 + 100,
        bottom: 40,
        x: index * 100,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
    });

    // A small press without moving the pointer is not a reorder.
    fireEvent.pointerDown(tiles[0], { button: 0, clientX: 20, pointerId: 1 });
    fireEvent.pointerUp(tiles[0], { clientX: 22, pointerId: 1 });
    expect(screen.queryByRole("radio", { name: "Custom" })).toBeNull();

    fireEvent.pointerDown(tiles[0], { button: 0, clientX: 20, pointerId: 1 });
    fireEvent.pointerMove(tiles[0], { clientX: 170, pointerId: 1 });
    fireEvent.pointerUp(tiles[0], { clientX: 170, pointerId: 1 });
    expect(
      screen
        .getByRole("radio", { name: "Custom" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(strip().children[0].getAttribute("aria-label")).toBe(
      "1st: moment #2, 0:25",
    );
  });

  it("scrolls a strip that's too long: a swipe leaves the order alone, a hold picks a tile up", () => {
    // jsdom lays nothing out: say that only this strip has more than fits.
    const isStrip = (element: Element) =>
      element.getAttribute("aria-label") === "Play order";
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(
      function (this: Element) {
        return isStrip(this) ? 700 : 0;
      },
    );
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(
      function (this: Element) {
        return isStrip(this) ? 300 : 0;
      },
    );
    vi.useFakeTimers();
    try {
      render(dialog(() => undefined));
      const strip = () => screen.getByRole("list", { name: "Play order" });
      const first = () => strip().children[0].getAttribute("aria-label");
      expect(strip().className).toContain("overflow-x-auto");
      act(() => {
        fireEvent.scroll(strip());
      });
      expect(strip().style.maskImage).toContain("transparent");
      const layOut = () =>
        Array.from(strip().children).forEach((tile, index) => {
          vi.spyOn(tile, "getBoundingClientRect").mockReturnValue({
            left: index * 100,
            width: 100,
          } as DOMRect);
        });
      layOut();
      const touch = { button: 0, pointerId: 1, pointerType: "touch" };

      // A swipe: the browser scrolls and takes the pointer over before the hold is up.
      fireEvent.pointerDown(strip().children[0], { ...touch, clientX: 20 });
      fireEvent.pointerMove(strip(), { ...touch, clientX: 170 });
      fireEvent.pointerCancel(strip(), touch);
      act(() => void vi.advanceTimersByTime(1000));
      fireEvent.pointerMove(strip(), { ...touch, clientX: 170 });
      expect(first()).toBe("1st: moment #1, 0:30");
      expect(fireEvent.touchMove(strip())).toBe(true); // free to scroll

      // A hold: the tile moves with the finger, and the strip stays still under it.
      fireEvent.pointerDown(strip().children[0], { ...touch, clientX: 20 });
      act(() => void vi.advanceTimersByTime(400));
      expect(fireEvent.touchMove(strip())).toBe(false);
      fireEvent.pointerMove(strip(), { ...touch, clientX: 170 });
      expect(first()).toBe("1st: moment #2, 0:25");
      fireEvent.pointerUp(strip(), touch);
      expect(fireEvent.touchMove(strip())).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("swaps a short clip with a longer one once, only past the longer one's middle", () => {
    render(dialog(() => undefined));
    const strip = () => screen.getByRole("list", { name: "Play order" });
    const first = () => strip().children[0].getAttribute("aria-label");
    // The strip as laid out for a 40 px tile dragged over a 200 px one, before and after the swap.
    const layOut = (widths: number[]) => {
      let left = 0;
      Array.from(strip().children).forEach((tile, index) => {
        vi.spyOn(tile, "getBoundingClientRect").mockReturnValue({
          left,
          width: widths[index],
        } as DOMRect);
        left += widths[index];
      });
    };
    layOut([40, 200]);
    fireEvent.pointerDown(strip().children[0], {
      button: 0,
      clientX: 20,
      pointerId: 1,
    });
    fireEvent.pointerMove(strip(), { clientX: 130, pointerId: 1 });
    expect(first()).toBe("1st: moment #1, 0:30");
    fireEvent.pointerMove(strip(), { clientX: 145, pointerId: 1 });
    expect(first()).toBe("1st: moment #2, 0:25");
    expect(document.activeElement).toBe(strip().children[1]);
    layOut([200, 40]);
    fireEvent.pointerMove(strip(), { clientX: 147, pointerId: 1 });
    expect(first()).toBe("1st: moment #2, 0:25");
  });

  it("tries again with the picked clips, trims, custom order and captions after a failed render", async () => {
    api.createHighlights.mockResolvedValueOnce({
      highlights: video("queued"),
      created: true,
    });
    api.getHighlights.mockResolvedValue(
      video("failed", {
        error: { code: "render_failed", message: "The render failed." },
      }),
    );
    render(dialog(() => undefined));

    const strip = screen.getByRole("list", { name: "Play order" });
    fireEvent.keyDown(strip.children[1], { key: "ArrowLeft" });
    const end1 = screen.getByLabelText("End of moment #1") as HTMLInputElement;
    fireEvent.change(end1, { target: { value: "2:20" } });
    fireEvent.keyDown(end1, { key: "Enter" });
    fireEvent.click(screen.getByRole("switch", { name: "Burn in captions" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );

    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(api.createHighlights).toHaveBeenCalledTimes(1);
    const firstRequest = api.createHighlights.mock
      .calls[0][0] as CreateHighlightsRequest;
    expect(firstRequest).toMatchObject({
      order: "custom",
      captions: true,
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 140 },
      ],
    });

    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 50,
      }),
      created: true,
    });
    fireEvent.click(retry);
    await screen.findByText(/The highlights video is ready/);
    expect(api.createHighlights).toHaveBeenCalledTimes(2);
    expect(api.createHighlights.mock.calls[1][0]).toEqual(firstRequest);
  });

  it("tries again with the picked clips when starting the render fails", async () => {
    api.createHighlights.mockRejectedValueOnce(new Error("offline"));
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 50,
      }),
      created: true,
    });
    render(dialog(() => undefined));
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    fireEvent.click(boxes[0]);
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    const retry = await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(retry);
    await screen.findByText(/The highlights video is ready/);
    expect(api.createHighlights).toHaveBeenCalledTimes(2);
    expect(api.createHighlights.mock.calls[1][0]).toEqual(
      api.createHighlights.mock.calls[0][0],
    );
    expect(api.createHighlights.mock.calls[1][0]).toMatchObject({
      order: "chronological",
      segments: [{ candidate_id: "c002", start_s: 251.5, end_s: 276.5 }],
    });
  });

  it("tries again with a reopened failed video's clips and custom order", async () => {
    api.getJobStatuses.mockResolvedValue([
      {
        job_id: "job_1",
        highlights: [
          {
            render_id: "hl_custom",
            kind: "highlights",
            candidate_id: null,
            state: "queued",
            file_available: false,
            download_url: null,
            duration_s: null,
            created_at: "2026-11-04T12:05:00Z",
            finished_at: null,
            automatic: false,
          },
        ],
      },
    ]);
    const custom = video("queued", {
      highlights_id: "hl_custom",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
      ],
      order: "custom",
      created_at: "2026-11-04T12:05:00Z",
    });
    api.getHighlights.mockResolvedValueOnce(custom).mockResolvedValue({
      ...custom,
      state: "failed",
      error: { code: "render_failed", message: "The render failed." },
    });
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 50,
      }),
      created: true,
    });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={{ captions: false, caption_style: null, highlights: false }}
        findLatest
        onClose={() => undefined}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText(/The highlights video is ready/);
    expect(api.createHighlights).toHaveBeenCalledWith({
      job_id: "job_1",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
      ],
      order: "custom",
      captions: false,
    });
  });

  it("opens the picker on a failed custom-order video and keeps its order", async () => {
    api.getJobStatuses.mockResolvedValue([
      {
        job_id: "job_1",
        highlights: [
          {
            render_id: "hl_custom",
            kind: "highlights",
            candidate_id: null,
            state: "queued",
            file_available: false,
            download_url: null,
            duration_s: null,
            created_at: "2026-11-04T12:05:00Z",
            finished_at: null,
            automatic: false,
          },
        ],
      },
    ]);
    const custom = video("queued", {
      highlights_id: "hl_custom",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
      ],
      order: "custom",
      created_at: "2026-11-04T12:05:00Z",
    });
    api.getHighlights.mockResolvedValueOnce(custom).mockResolvedValue({
      ...custom,
      state: "failed",
      error: null,
    });
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 50,
      }),
      created: true,
    });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={{ captions: false, caption_style: null, highlights: false }}
        findLatest
        onClose={() => undefined}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Adjust the moments" }),
    );
    expect(
      screen
        .getByRole("radio", { name: "Custom" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    const strip = screen.getByRole("list", { name: "Play order" });
    expect(strip.children[0].getAttribute("aria-label")).toBe(
      "1st: moment #2, 0:25",
    );
    expect(strip.children[1].getAttribute("aria-label")).toBe(
      "2nd: moment #1, 0:30",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await vi.waitFor(() => expect(api.createHighlights).toHaveBeenCalled());
    expect(api.createHighlights.mock.calls[0][0]).toMatchObject({
      order: "custom",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
      ],
    });
  });
});

describe("HighlightsDialog repeated custom segments", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    api.getHighlights.mockReset();
  });

  async function renderRepeatedCustomOrder() {
    api.getJobStatuses.mockResolvedValue([
      {
        job_id: "job_1",
        highlights: [
          {
            render_id: "hl_repeat",
            kind: "highlights",
            candidate_id: null,
            state: "queued",
            file_available: false,
            download_url: null,
            duration_s: null,
            created_at: "2026-11-04T12:05:00Z",
            finished_at: null,
            automatic: false,
          },
        ],
      },
    ]);
    const repeated = video("queued", {
      highlights_id: "hl_repeat",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
      ],
      order: "custom",
      created_at: "2026-11-04T12:05:00Z",
    });
    api.getHighlights.mockResolvedValueOnce(repeated).mockResolvedValue({
      ...repeated,
      state: "failed",
      error: null,
    });
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 50,
      }),
      created: true,
    });
    render(
      <HighlightsDialog
        jobId="job_1"
        videoId="9000000001"
        vodDurationS={360}
        candidates={candidates}
        automatic={{ captions: false, caption_style: null, highlights: false }}
        findLatest
        onClose={() => undefined}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Adjust the moments" }),
    );
  }

  function labels(strip: HTMLElement): (string | null)[] {
    return Array.from(strip.children).map((tile) =>
      tile.getAttribute("aria-label"),
    );
  }

  it("keeps repeated pieces in order, moves the chosen entry, and sends them all", async () => {
    await renderRepeatedCustomOrder();
    const strip = () => screen.getByRole("list", { name: "Play order" });
    expect(labels(strip())).toEqual([
      "1st: moment #2, 0:25",
      "2nd: moment #1, 0:30",
      "3rd: moment #2, 0:25",
    ]);

    // Move the middle entry (moment #1) left: [c001, c002, c002].
    fireEvent.keyDown(strip().children[1], { key: "ArrowLeft" });
    expect(labels(strip())).toEqual([
      "1st: moment #1, 0:30",
      "2nd: moment #2, 0:25",
      "3rd: moment #2, 0:25",
    ]);
    expect(screen.getByText("Moved moment #1 to 1st place.")).toBeTruthy();
    expect(document.activeElement).toBe(strip().children[0]);

    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await vi.waitFor(() => expect(api.createHighlights).toHaveBeenCalled());
    expect(api.createHighlights.mock.calls[0][0]).toMatchObject({
      order: "custom",
      segments: [
        { candidate_id: "c001", start_s: 118, end_s: 148 },
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
      ],
    });
  });

  it("does not announce an edge move or swapping identical repeated pieces", async () => {
    await renderRepeatedCustomOrder();
    const strip = () => screen.getByRole("list", { name: "Play order" });

    // At the start there is nothing to move left to.
    fireEvent.keyDown(strip().children[0], { key: "ArrowLeft" });
    expect(screen.queryByText(/^Moved moment/)).toBeNull();
    expect(labels(strip())).toEqual([
      "1st: moment #2, 0:25",
      "2nd: moment #1, 0:30",
      "3rd: moment #2, 0:25",
    ]);

    // A real move: the middle entry goes to the end.
    fireEvent.keyDown(strip().children[1], { key: "ArrowRight" });
    expect(labels(strip())).toEqual([
      "1st: moment #2, 0:25",
      "2nd: moment #2, 0:25",
      "3rd: moment #1, 0:30",
    ]);
    expect(screen.getByText("Moved moment #1 to 3rd place.")).toBeTruthy();

    // Swapping the two identical moment #2 pieces changes nothing visible, so it is not
    // announced as a move.
    fireEvent.keyDown(strip().children[1], { key: "ArrowLeft" });
    expect(labels(strip())).toEqual([
      "1st: moment #2, 0:25",
      "2nd: moment #2, 0:25",
      "3rd: moment #1, 0:30",
    ]);
    expect(screen.getByText("Moved moment #1 to 3rd place.")).toBeTruthy();
    expect(screen.queryByText("Moved moment #2 to 1st place.")).toBeNull();
  });
});

describe("HighlightsDialog recovered renders", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    api.getHighlights.mockReset();
  });

  it("recovers a resumed-by-ID render's picked request on Try again", async () => {
    const picked = video("failed", {
      highlights_id: "hl_custom",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
      ],
      order: "custom",
      captions: true,
      caption_style: "bold",
      error: { code: "render_failed", message: "The render failed." },
    });
    api.getHighlights
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(picked);
    api.createHighlights.mockResolvedValue({
      highlights: video("done", {
        download_url: "/mock-media/highlights.mp4",
        duration_s: 50,
      }),
      created: true,
    });

    function Host() {
      const control = useHighlightsRender();
      const started = useRef(false);
      const opened = useRef(false);
      useEffect(() => {
        if (started.current) return;
        started.current = true;
        control.follow(() => api.getHighlights("hl_custom"), null, "hl_custom");
      }, [control]);
      if (control.render.phase === "failed") opened.current = true;
      if (!opened.current) return null;
      return (
        <HighlightsDialog
          jobId="job_1"
          videoId="9000000001"
          vodDurationS={360}
          candidates={candidates}
          render={control}
          onClose={() => undefined}
        />
      );
    }

    render(<Host />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText(/The highlights video is ready/);
    expect(api.getHighlights).toHaveBeenCalledTimes(2);
    expect(api.createHighlights).toHaveBeenCalledWith({
      job_id: "job_1",
      segments: [
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
      ],
      order: "custom",
      captions: true,
      caption_style: "bold",
    });
  });
});
