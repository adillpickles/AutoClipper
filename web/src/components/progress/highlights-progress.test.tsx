// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HIGHLIGHTS_PROGRESS_STEPS,
  HighlightsProgressPanel,
  highlightsStepStatuses,
  locateHighlightsProgress,
} from "@/components/progress/highlights-progress";
import type { HighlightsVideo } from "@/lib/api/types";

function video(
  state: HighlightsVideo["state"],
  overrides: Partial<HighlightsVideo> = {},
): HighlightsVideo {
  return {
    highlights_id: "hl_1",
    job_id: "job_1",
    video_id: "9000000001",
    segments: [],
    order: "chronological",
    captions: true,
    state,
    progress: null,
    error: null,
    download_url: null,
    filename: null,
    duration_s: null,
    created_at: "2026-11-04T12:00:00Z",
    started_at: null,
    updated_at: "2026-11-04T12:00:00Z",
    finished_at: null,
    ...overrides,
  } as HighlightsVideo;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("HighlightsProgressPanel", () => {
  it("starts with a plain starting line", () => {
    render(<HighlightsProgressPanel highlights={null} keepsGoing={false} />);
    expect(screen.getByText("Starting the highlights video…")).toBeTruthy();
  });

  it("shows the three quiet steps while queued, with no bar", () => {
    render(
      <HighlightsProgressPanel
        highlights={video("queued")}
        keepsGoing={false}
      />,
    );
    expect(screen.getByRole("list", { name: "Highlights steps" })).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByText("Video")).toBeTruthy();
    expect(screen.getByText("Captions")).toBeTruthy();
    expect(screen.getByText("Render")).toBeTruthy();
    expect(
      screen
        .getByRole("list", { name: "Highlights steps" })
        .querySelectorAll('[aria-current="step"]').length,
    ).toBe(0);
  });

  it("marks the current stage and shows the whole-render bar and percent", () => {
    render(
      <HighlightsProgressPanel
        highlights={video("running", {
          progress: {
            stage: "rendering",
            stage_index: 3,
            stage_count: 3,
            stage_fraction: null,
            message: "Rendering the highlights video",
            overall_fraction: 0.88,
            eta_s: null,
          },
        })}
        keepsGoing={false}
      />,
    );
    const steps = screen.getByRole("list", { name: "Highlights steps" });
    expect(within(steps).getByTestId("highlights-step").textContent).toBe(
      "Rendering the highlights video",
    );
    expect(steps.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    const bars = screen.getAllByRole("progressbar");
    expect(bars).toHaveLength(1);
    expect(bars[0].getAttribute("aria-label")).toBe(
      "Highlights video progress",
    );
    expect(bars[0].getAttribute("aria-valuenow")).toBe("88");
    expect(screen.getByText("88%")).toBeTruthy();
    // Captions ran and finished: done, not current.
    const items = within(steps).getAllByRole("listitem");
    expect(items[0].textContent).toContain("done");
    expect(items[1].textContent).toContain("done");
    expect(items[2].textContent).toContain("in progress");
  });

  it("shows Captions are off when captions were not requested", () => {
    render(
      <HighlightsProgressPanel
        highlights={video("running", {
          captions: false,
          progress: {
            stage: "obtaining_media",
            stage_index: 1,
            stage_count: 3,
            stage_fraction: null,
            message: "Getting the video",
            overall_fraction: null,
            eta_s: null,
          },
        })}
        keepsGoing
      />,
    );
    expect(screen.getByText("Captions are off")).toBeTruthy();
    expect(screen.queryByText(/\(off\)/)).toBeNull();
    expect(screen.getByText("Getting the video")).toBeTruthy();
    expect(screen.getByText(/You can close this/)).toBeTruthy();
  });

  it("keeps the analysis rail's motion off with reduced motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    render(
      <HighlightsProgressPanel
        highlights={video("running", {
          progress: {
            stage: "obtaining_media",
            stage_index: 1,
            stage_count: 3,
            stage_fraction: null,
            message: "Getting the video",
            overall_fraction: null,
            eta_s: null,
          },
        })}
        keepsGoing={false}
      />,
    );
    expect(document.querySelector(".progress-halo")).toBeNull();
  });
});

describe("highlights progress mapping", () => {
  it("places known and unknown stages and maps their statuses", () => {
    expect(
      locateHighlightsProgress({
        stage: "transcribing",
        stage_index: 2,
        stage_count: 3,
        stage_fraction: null,
        message: "Generating captions",
        overall_fraction: null,
        eta_s: null,
      }),
    ).toEqual({ index: 1, activity: "Generating captions" });
    expect(
      locateHighlightsProgress({
        stage: "future_stage",
        stage_index: 2,
        stage_count: 3,
        stage_fraction: null,
        message: "Doing something new",
        overall_fraction: null,
        eta_s: null,
      }),
    ).toEqual({ index: 1, activity: "Doing something new" });
    expect(locateHighlightsProgress(null)).toBeNull();

    expect(
      highlightsStepStatuses({
        state: "running",
        captions: false,
        progress: {
          stage: "rendering",
          stage_index: 3,
          stage_count: 3,
          stage_fraction: null,
          message: "Rendering the highlights video",
          overall_fraction: null,
          eta_s: null,
        },
      }),
    ).toEqual(["done", "skipped", "current"]);
    expect(HIGHLIGHTS_PROGRESS_STEPS.map((step) => step.label)).toEqual([
      "Video",
      "Captions",
      "Render",
    ]);
  });
});
