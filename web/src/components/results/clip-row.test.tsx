// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ClipIconActions } from "@/components/results/clip-actions";
import { ClipRow } from "@/components/results/clip-row";
import type { Candidate, Export } from "@/lib/api/types";
import type { ClipExport } from "@/lib/clip-export";

// jsdom can't decode video: by default the poster never arrives.
const poster = vi.hoisted(() => ({
  clipPoster: vi.fn((url: string) => {
    void url;
    return new Promise<string>(() => {});
  }),
}));

vi.mock("@/lib/clip-poster", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/clip-poster")>(
      "@/lib/clip-poster",
    );
  return { ...actual, clipPoster: poster.clipPoster };
});

const VOD = {
  video_id: "9000000001",
  broadcaster_display_name: "user_001",
  created_at: "2026-10-12T18:00:00Z",
};

const RICH_CANDIDATE: Candidate = {
  candidate_id: "c001",
  rank: 1,
  score: 3.42,
  start_s: 118,
  end_s: 148,
  source: "both",
  n_viewer_clips: 3,
  top_signals: ["chat_msg_rate_z", "audio_rms_max_z"],
  title: "Loud audio & laughing chat",
  reason:
    "Chat jumped to 6× its usual rate with lots of laugh reactions; loudest moment of the stream; 3 viewer clips",
  signal_details: [
    {
      kind: "chat_rate",
      label: "Chat rate",
      detail: "6× usual stream rate (z=3.4)",
    },
    {
      kind: "audio_loudness",
      label: "Audio loudness",
      detail: "Loudest moment of the stream (z=2.6)",
    },
    {
      kind: "viewer_clips",
      label: "Viewer clips",
      detail: "3 viewer clips overlap this moment",
    },
  ],
  signal_strength: { chat_z: 3.4, audio_z: 2.6 },
};

function exportIn(
  state: Export["state"],
  overrides: Partial<Export> = {},
): Export {
  return {
    export_id: "exp_1",
    job_id: "job_1",
    candidate_id: "c001",
    video_id: "9000000001",
    start_s: 118,
    end_s: 148,
    layout: "center_crop",
    captions: true,
    state,
    progress: null,
    error: null,
    download_url: state === "done" ? "/api/v1/exports/exp_1/file" : null,
    created_at: "2026-10-19T15:05:00Z",
    started_at: null,
    updated_at: "2026-10-19T15:05:00Z",
    finished_at: null,
    ...overrides,
  };
}

const URL = "http://127.0.0.1:8000/api/v1/exports/exp_1/file";
const DONE: ClipExport = { kind: "export", export: exportIn("done"), url: URL };

function renderRow(
  clip: ClipExport,
  candidate: Candidate = RICH_CANDIDATE,
  onRetry = vi.fn(),
) {
  return render(
    <ClipRow
      jobId="job_1"
      candidate={candidate}
      score={99}
      clip={clip}
      vod={VOD}
      onRetry={onRetry}
    />,
  );
}

afterEach(() => {
  cleanup();
  poster.clipPoster.mockReset();
  poster.clipPoster.mockImplementation(() => new Promise<string>(() => {}));
});

describe("ClipRow", () => {
  it("shows the score, grades, title, place in the stream, reason and signals", () => {
    renderRow(DONE);

    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe(
      "#1 Loud audio & laughing chat",
    );
    expect(screen.getAllByText("99").length).toBeGreaterThan(0);
    expect(screen.getByText(/1:58–2:28/)).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Watch clip 1 on Twitch" })
        .getAttribute("href"),
    ).toBe("https://www.twitch.tv/videos/9000000001?t=1m58s");
    expect(screen.getByText(RICH_CANDIDATE.reason!)).toBeTruthy();
    const signals = screen.getByRole("list", { name: "Signals" });
    expect(signals.textContent).toContain("Chat rate");
    expect(signals.textContent).toContain("6× usual stream rate (z=3.4)");
  });

  it("puts the pop-up's score and actions on solid panels, and keeps the player 9:16", () => {
    render(
      <ClipRow
        jobId="job_1"
        candidate={RICH_CANDIDATE}
        score={99}
        clip={DONE}
        vod={VOD}
        onRetry={vi.fn()}
        variant="dialog"
      />,
    );
    // Over the scrim, nothing under the pop-up may show through these columns (#281).
    for (const id of ["clip-score-column", "clip-actions-column"]) {
      expect(screen.getByTestId(id).className).toMatch(/bg-surface-panel/);
      expect(screen.getByTestId(id).className).toMatch(/border-border-strong/);
    }
    // The player keeps its own height rather than the text column's.
    const player = screen
      .getByLabelText(/^Clip 1, 1:58–2:28/)
      .closest(".aspect-\\[9\\/16\\]");
    expect(player?.className).toContain("self-start");
  });

  it("falls back cleanly for legacy 1.0 candidates without explanation fields", () => {
    renderRow(DONE, {
      candidate_id: "c009",
      rank: 9,
      score: 0.4,
      start_s: 10,
      end_s: 40,
      source: "viewer_clips",
      n_viewer_clips: 2,
      top_signals: ["chat_msg_rate_z"],
    });
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe(
      "#9 Chat surge",
    );
    // The reason and the signal line both fall back to the feature's phrase.
    expect(screen.getAllByText("Chat exploded")).toHaveLength(2);
    // Chat leads the top signals (A), two viewer clips (B).
    const grades = screen.getAllByRole("list", { name: "Grades" })[0];
    expect(grades.textContent).toContain("AChat");
    expect(grades.textContent).toContain("BViewer clips");
  });

  it("uses the clean server export filename on the download link", () => {
    renderRow({
      kind: "export",
      url: URL,
      export: exportIn("done", {
        filename: "user_001_2026-10-12_Loud-audio-laughing-chat_00-01-58.mp4",
      }),
    });
    const link = screen.getByRole("link", { name: "Download clip 1" });
    expect(link.getAttribute("href")).toBe(URL);
    expect(link.getAttribute("download")).toBe(
      "user_001_2026-10-12_Loud-audio-laughing-chat_00-01-58.mp4",
    );
    expect(
      screen.getByRole("link", { name: "Edit clip 1" }).getAttribute("href"),
    ).toBe("/jobs/job_1/results/c001");
  });

  it("shows a frame of the clip before it plays instead of a black box (#217)", async () => {
    let resolvePoster: (url: string) => void = () => {};
    poster.clipPoster.mockReturnValue(
      new Promise<string>((resolve) => {
        resolvePoster = resolve;
      }),
    );
    const { container } = renderRow(DONE);

    const video = container.querySelector("video");
    // The player never preloads the video itself: a placeholder covers it until the poster is in.
    expect(video?.getAttribute("preload")).toBe("none");
    expect(poster.clipPoster).toHaveBeenCalledWith(URL, { width: undefined });
    expect(screen.getByTestId("clip-frame-placeholder")).toBeTruthy();

    await act(async () => resolvePoster("data:image/jpeg;base64,AAAA"));
    expect(video?.getAttribute("poster")).toBe("data:image/jpeg;base64,AAAA");
    expect(screen.queryByTestId("clip-frame-placeholder")).toBeNull();
  });

  it("plays the finished vertical export, letterboxed rather than cropped", () => {
    const { container } = renderRow(DONE);
    const video = container.querySelector("video");
    expect(video?.getAttribute("src")).toBe(URL);
    // An author object-fit wins over the browser's fullscreen default, so `object-cover` would
    // crop the 9:16 clip to a landscape band in fullscreen (#185).
    expect(video?.classList.contains("object-contain")).toBe(true);
    expect(video?.classList.contains("object-cover")).toBe(false);
  });

  it("shows one play button at rest, and the browser's controls once it plays", () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(() => Promise.resolve());
    const { container } = renderRow(DONE);
    const video = container.querySelector("video")!;
    expect(video.hasAttribute("controls")).toBe(false);

    fireEvent.click(
      screen.getByRole("button", { name: /^Play Clip 1, 1:58–2:28/ }),
    );
    expect(play).toHaveBeenCalledTimes(1);
    expect(video.hasAttribute("controls")).toBe(true);
    expect(screen.queryByRole("button", { name: /^Play / })).toBeNull();
    // Focus moves on to the video rather than falling to the page.
    expect(document.activeElement).toBe(video);
    play.mockRestore();
  });

  it("shows the controls when the video plays or takes focus another way", () => {
    const { container } = renderRow(DONE);
    const video = container.querySelector("video")!;
    fireEvent.focus(video);
    expect(video.hasAttribute("controls")).toBe(true);
  });

  it("offers to render a moment past the top 10 that hasn't been asked for", () => {
    const onRender = vi.fn();
    render(
      <ClipRow
        jobId="job_1"
        candidate={{ ...RICH_CANDIDATE, rank: 14 }}
        score={60}
        clip={{ kind: "pending" }}
        vod={VOD}
        onRetry={vi.fn()}
        onRender={onRender}
      />,
    );
    expect(screen.queryByText("Queued")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /render this clip/i }));
    expect(onRender).toHaveBeenCalledTimes(1);
  });

  it("says the chat replay was missing for an older result without signal_strength", () => {
    render(
      <ClipRow
        jobId="job_1"
        candidate={{
          ...RICH_CANDIDATE,
          top_signals: ["audio_rms_max_z"],
          signal_details: [],
          signal_strength: undefined,
        }}
        score={99}
        clip={DONE}
        vod={VOD}
        onRetry={vi.fn()}
        warnings={[{ code: "chat_missing" }]}
      />,
    );
    const grades = screen.getAllByRole("list", { name: "Grades" })[0];
    expect(grades.textContent).toContain(
      "No chat replay was available for this VOD",
    );
  });

  it("says when the finished clip can't be played", () => {
    const { container } = renderRow(DONE);
    fireEvent.error(container.querySelector("video")!);
    expect(screen.getByText(/can't be played here/)).toBeTruthy();
    // The download stays.
    expect(screen.getByRole("link", { name: "Download clip 1" })).toBeTruthy();
  });

  it.each<[string, ClipExport, (container: HTMLElement) => void]>([
    [
      "no export yet",
      { kind: "pending" },
      () => expect(screen.getByText("Queued")).toBeTruthy(),
    ],
    [
      "a queued export",
      { kind: "export", export: exportIn("queued"), url: null },
      () => expect(screen.getByText("Queued")).toBeTruthy(),
    ],
    [
      "a running export",
      {
        kind: "export",
        export: exportIn("running", {
          progress: {
            stage: "transcribing",
            stage_index: 2,
            stage_count: 3,
            stage_fraction: 0.5,
            message: "Transcribing",
          },
        }),
        url: null,
      },
      () =>
        expect(
          screen
            .getByRole("progressbar", { name: "Rendering" })
            .getAttribute("aria-valuetext"),
        ).toBe("Rendering 50%"),
    ],
    [
      "a failed export",
      {
        kind: "export",
        export: exportIn("failed", {
          error: {
            code: "render_failed",
            message: "FFmpeg failed.",
            details: null,
          },
        }),
        url: null,
      },
      () =>
        expect(screen.getByRole("alert").textContent).toContain(
          "FFmpeg failed.",
        ),
    ],
    [
      "unavailable media",
      { kind: "unavailable", message: "Export isn't available." },
      () => expect(screen.getByText("Export isn't available.")).toBeTruthy(),
    ],
    [
      "a request error",
      { kind: "error", message: "Couldn't start the export." },
      () =>
        expect(screen.getByRole("alert").textContent).toContain(
          "Couldn't start the export.",
        ),
    ],
    [
      "a done export without a file URL",
      {
        kind: "export",
        export: exportIn("done", { download_url: null }),
        url: null,
      },
      () =>
        expect(
          screen.getByRole("button", {
            name: /Download clip 1 \(not ready yet\)/,
          }),
        ).toBeTruthy(),
    ],
  ])("shows a status instead of any video for %s", (_name, clip, check) => {
    const { container } = renderRow(clip);
    expect(container.querySelector("video")).toBeNull();
    check(container);
  });

  it("retries a failed render", () => {
    const onRetry = vi.fn();
    renderRow(
      {
        kind: "export",
        export: exportIn("failed", {
          error: { code: "render_failed", message: "Failed.", details: null },
        }),
        url: null,
      },
      RICH_CANDIDATE,
      onRetry,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Try again rendering clip 1" }),
    );
    expect(onRetry).toHaveBeenCalledWith(RICH_CANDIDATE);
  });
});

describe("ClipIconActions", () => {
  function renderActions(clip: ClipExport) {
    return render(
      <ClipIconActions
        jobId="job_1"
        candidate={{ ...RICH_CANDIDATE, rank: 2 }}
        clip={clip}
        vod={VOD}
      />,
    );
  }

  it("keeps Download and Share disabled until the clip is ready, Edit always works", () => {
    renderActions({ kind: "export", export: exportIn("running"), url: null });
    expect(
      (
        screen.getByRole("button", {
          name: "Download clip 2 (not ready yet)",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Share clip 2 (not ready yet)",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(screen.getByRole("link", { name: "Edit clip 2" })).toBeTruthy();
  });

  it("shares the export's own start", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    renderActions({
      kind: "export",
      export: exportIn("done", { start_s: 125 }),
      url: "/x.mp4",
    });
    expect(
      screen
        .getByRole("link", { name: "Download clip 2" })
        .getAttribute("href"),
    ).toBe("/x.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Share clip 2" }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: /Copy VOD timestamp link/ }),
      );
    });
    expect(writeText).toHaveBeenCalledWith(
      "https://www.twitch.tv/videos/9000000001?t=2m5s",
    );
  });
});
