// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ClipCover,
  ClipPlayer,
  ClipThumb,
  clipLengthS,
  DurationChip,
} from "@/components/results/clip-frames";
import type { Candidate, Export } from "@/lib/api/types";
import type { ClipExport } from "@/lib/clip-export";

const state = vi.hoisted(() => ({
  clipPoster:
    vi.fn<(url: string, opts?: { atS?: number | null }) => Promise<string>>(),
}));

vi.mock("@/lib/clip-poster", () => ({
  clipPoster: state.clipPoster,
}));

// The player itself (poster capture, controls) is covered elsewhere; here the
// stub stands in so ClipPlayer's choice of frame can be asserted, and can fail.
vi.mock("@/components/poster-video", () => ({
  PosterVideo: ({
    src,
    label,
    onFailed,
    eager,
  }: {
    src: string;
    label: string;
    onFailed?: () => void;
    eager?: boolean;
  }) => (
    <div
      data-testid="poster-video"
      data-src={src}
      data-label={label}
      data-eager={String(Boolean(eager))}
    >
      <button type="button" onClick={onFailed}>
        Fail video
      </button>
    </div>
  ),
}));

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: "c003",
    rank: 3,
    score: 0.9,
    start_s: 100,
    end_s: 160,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: [],
    ...overrides,
  };
}

function exportObj(
  exportState: Export["state"],
  startS = 10,
  endS = 40,
): Export {
  return {
    export_id: "e1",
    job_id: "job_1",
    candidate_id: "c003",
    video_id: "123",
    start_s: startS,
    end_s: endS,
    layout: "split",
    captions: true,
    state: exportState,
    progress: null,
    error: null,
    download_url: null,
    created_at: "2026-11-28T12:00:00Z",
    started_at: null,
    updated_at: "2026-11-28T12:00:00Z",
    finished_at: null,
  };
}

const readyClip = (url = "https://cdn/clip.mp4"): ClipExport => ({
  kind: "export",
  export: exportObj("done"),
  url,
});
const workingClip = (): ClipExport => ({
  kind: "export",
  export: exportObj("queued"),
  url: null,
});
const idleClip = (withPreview = true): ClipExport => ({
  kind: "idle",
  preview: withPreview ? { url: "https://cdn/preview.mp4", atS: 12 } : null,
});

const imgSrcs = (container: HTMLElement) =>
  [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));

beforeEach(() => {
  state.clipPoster.mockReset();
  state.clipPoster.mockResolvedValue("data:image/poster");
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("clipLengthS and DurationChip", () => {
  it("uses the rendered file's length for any export, else the moment's", () => {
    expect(clipLengthS(candidate(), readyClip())).toBe(30);
    // Even a queued export already knows its trimmed length.
    expect(clipLengthS(candidate(), workingClip())).toBe(30);
    expect(clipLengthS(candidate(), idleClip())).toBe(60);
    expect(clipLengthS(candidate(), { kind: "pending" })).toBe(60);
    expect(clipLengthS(candidate(), { kind: "error", message: "boom" })).toBe(
      60,
    );
    expect(
      clipLengthS(candidate(), { kind: "unavailable", message: "none" }),
    ).toBe(60);
  });

  it("names the length for assistive tech", () => {
    const { container } = render(<DurationChip seconds={65} />);
    expect(container.textContent).toContain("Length");
    expect(container.textContent).toContain("1:05");
  });
});

describe("ClipThumb", () => {
  it("renders nothing with no clip and no backdrop, and asks for no poster", () => {
    const { container } = render(
      <ClipThumb clip={undefined} backdrop={null} />,
    );
    expect(container.firstChild).toBeNull();
    expect(state.clipPoster).not.toHaveBeenCalled();
  });

  it("falls back to the VOD thumbnail while there is no poster", () => {
    const { container } = render(
      <ClipThumb clip={{ kind: "pending" }} backdrop="vod.jpg" />,
    );
    expect(imgSrcs(container)).toEqual(["vod.jpg"]);
  });

  it("shows a ready clip's poster over a blurred copy of itself", async () => {
    const { container } = render(
      <ClipThumb clip={readyClip()} backdrop="vod.jpg" />,
    );
    await waitFor(() =>
      expect(imgSrcs(container)).toEqual([
        "data:image/poster",
        "data:image/poster",
      ]),
    );
    expect(state.clipPoster).toHaveBeenCalledWith("https://cdn/clip.mp4", {
      atS: null,
    });
  });

  it("grabs an idle clip's frame from its preview at the moment", async () => {
    const { container } = render(
      <ClipThumb clip={idleClip()} backdrop="vod.jpg" />,
    );
    await waitFor(() =>
      expect(imgSrcs(container)).toContain("data:image/poster"),
    );
    expect(state.clipPoster).toHaveBeenCalledWith("https://cdn/preview.mp4", {
      atS: 12,
    });
  });

  it("keeps the backdrop when no poster can be captured", async () => {
    state.clipPoster.mockRejectedValue(new Error("no canvas"));
    const { container } = render(
      <ClipThumb clip={readyClip()} backdrop="vod.jpg" />,
    );
    await waitFor(() => expect(state.clipPoster).toHaveBeenCalled());
    await waitFor(() => expect(imgSrcs(container)).toEqual(["vod.jpg"]));
  });
});

describe("ClipCover", () => {
  it("shows a ready clip's poster and no status", async () => {
    const { container } = render(
      <ClipCover
        candidate={candidate()}
        clip={readyClip()}
        backdrop="vod.jpg"
        onRetry={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(imgSrcs(container)).toContain("data:image/poster"),
    );
    expect(imgSrcs(container)).not.toContain("vod.jpg");
    expect(screen.queryByText(/Render failed|Queued|Rendering/)).toBeNull();
  });

  it("dims the backdrop with a sheen and the queued pill while working", () => {
    const { container } = render(
      <ClipCover
        candidate={candidate()}
        clip={workingClip()}
        backdrop="vod.jpg"
        onRetry={() => undefined}
      />,
    );
    expect(imgSrcs(container)).toEqual(["vod.jpg", "vod.jpg"]);
    expect(
      container.querySelector('[class*="animate-[sheen_2.6s"]'),
    ).toBeTruthy();
    expect(screen.getByText("Queued")).toBeTruthy();
  });

  it("offers Render for an idle clip only when rendering is possible", () => {
    const onRender = vi.fn();
    const { rerender } = render(
      <ClipCover
        candidate={candidate()}
        clip={idleClip(false)}
        backdrop={null}
        onRetry={() => undefined}
        onRender={onRender}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Render clip 3" }));
    expect(onRender).toHaveBeenCalledOnce();

    rerender(
      <ClipCover
        candidate={candidate()}
        clip={idleClip(false)}
        backdrop={null}
        onRetry={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: /Render/ })).toBeNull();
  });

  it("shows the failure reason and retries from the cover", () => {
    const onRetry = vi.fn();
    render(
      <ClipCover
        candidate={candidate()}
        clip={{ kind: "error", message: "ffmpeg exploded" }}
        backdrop={null}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("clip-failure-reason").textContent).toBe(
      "ffmpeg exploded",
    );
    fireEvent.click(screen.getByRole("button", { name: /Try again.*clip 3/ }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("says there is no video for an unavailable clip", () => {
    render(
      <ClipCover
        candidate={candidate()}
        clip={{ kind: "unavailable", message: "No file" }}
        backdrop={null}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByText("No video")).toBeTruthy();
  });

  it("renders many covers independently, and swaps the frame when a clip finishes", async () => {
    const onRetry = () => undefined;
    const { container, rerender } = render(
      <div>
        <section aria-label="one">
          <ClipCover
            candidate={candidate({ rank: 1 })}
            clip={readyClip()}
            backdrop="vod.jpg"
            onRetry={onRetry}
          />
        </section>
        <section aria-label="two">
          <ClipCover
            candidate={candidate({ rank: 2 })}
            clip={idleClip(false)}
            backdrop="vod.jpg"
            onRetry={onRetry}
            onRender={() => undefined}
          />
        </section>
        <section aria-label="three">
          <ClipCover
            candidate={candidate({ rank: 3 })}
            clip={{ kind: "error", message: "nope" }}
            backdrop="vod.jpg"
            onRetry={onRetry}
          />
        </section>
      </div>,
    );
    await waitFor(() =>
      expect(imgSrcs(container)).toContain("data:image/poster"),
    );
    expect(screen.getByRole("button", { name: "Render clip 2" })).toBeTruthy();
    expect(screen.getByText("nope")).toBeTruthy();

    // Rerendering one cover from idle to ready swaps its frame to the poster.
    rerender(
      <div>
        <section aria-label="one">
          <ClipCover
            candidate={candidate({ rank: 1 })}
            clip={readyClip()}
            backdrop="vod.jpg"
            onRetry={onRetry}
          />
        </section>
        <section aria-label="two">
          <ClipCover
            candidate={candidate({ rank: 2 })}
            clip={readyClip()}
            backdrop="vod.jpg"
            onRetry={onRetry}
          />
        </section>
        <section aria-label="three">
          <ClipCover
            candidate={candidate({ rank: 3 })}
            clip={{ kind: "error", message: "nope" }}
            backdrop="vod.jpg"
            onRetry={onRetry}
          />
        </section>
      </div>,
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Render clip 2" }),
      ).toBeNull(),
    );
  });
});

describe("ClipPlayer", () => {
  it("plays a ready clip with its stream span, and no duration chip", () => {
    render(
      <ClipPlayer
        candidate={candidate()}
        clip={readyClip()}
        onRetry={() => undefined}
      />,
    );
    const player = screen.getByTestId("poster-video");
    expect(player.dataset.src).toBe("https://cdn/clip.mp4");
    expect(player.dataset.label).toBe("Clip 3, 1:40–2:40 in the stream");
    expect(player.dataset.eager).toBe("false");
    expect(screen.queryByText(/Length/)).toBeNull();
  });

  it("loads a ready clip eagerly when asked (the pop-up)", () => {
    render(
      <ClipPlayer
        candidate={candidate()}
        clip={readyClip()}
        onRetry={() => undefined}
        eager
      />,
    );
    expect(screen.getByTestId("poster-video").dataset.eager).toBe("true");
  });

  it("replaces a video that fails to load with the download note", () => {
    render(
      <ClipPlayer
        candidate={candidate()}
        clip={readyClip()}
        onRetry={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Fail video" }));
    expect(screen.queryByTestId("poster-video")).toBeNull();
    expect(
      screen.getByText(/can't be played here\. Download it instead/),
    ).toBeTruthy();
  });

  it("offers Render this clip, shows its preview frame, and moves focus to the frame", async () => {
    const onRender = vi.fn();
    const { container } = render(
      <ClipPlayer
        candidate={candidate()}
        clip={idleClip()}
        onRetry={() => undefined}
        onRender={onRender}
      />,
    );
    await waitFor(() =>
      expect(imgSrcs(container)).toContain("data:image/poster"),
    );
    expect(state.clipPoster).toHaveBeenCalledWith("https://cdn/preview.mp4", {
      atS: 12,
    });

    fireEvent.click(screen.getByRole("button", { name: /Render this clip/ }));
    expect(onRender).toHaveBeenCalledOnce();
    const frame = container.querySelector('[tabindex="-1"]');
    expect(document.activeElement).toBe(frame);
  });

  it("shows the moment's length while an idle clip without Render waits", () => {
    const { container } = render(
      <ClipPlayer
        candidate={candidate()}
        clip={idleClip(false)}
        onRetry={() => undefined}
      />,
    );
    expect(container.textContent).toContain("Length");
    expect(container.textContent).toContain("1:00");
    expect(
      screen.queryByRole("button", { name: /Render this clip/ }),
    ).toBeNull();
  });

  it("shows progress and the export's length for a working clip", () => {
    const { container } = render(
      <ClipPlayer
        candidate={candidate()}
        clip={workingClip()}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(container.textContent).toContain("0:30");
  });

  it("shows the failure and retries for a failed clip", () => {
    const onRetry = vi.fn();
    render(
      <ClipPlayer
        candidate={candidate()}
        clip={{ kind: "error", message: "render blew up" }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText("render blew up")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Try again.*clip 3/ }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("shows why a clip is unavailable, with its length", () => {
    const { container } = render(
      <ClipPlayer
        candidate={candidate()}
        clip={{ kind: "unavailable", message: "This VOD has no video file." }}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "This VOD has no video file.",
    );
    expect(container.textContent).toContain("1:00");
  });
});
