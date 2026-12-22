import { describe, expect, it } from "vitest";

import { highlightsStatusOf } from "@/components/results/use-finished-highlights";
import type { HighlightsVideo, Progress } from "@/lib/api/types";
import type { HighlightsRender } from "@/lib/use-highlights-render";

function video(overrides: Partial<HighlightsVideo> = {}): HighlightsVideo {
  return {
    highlights_id: "h1",
    job_id: "j1",
    video_id: "v1",
    segments: [],
    order: "chronological",
    captions: false,
    state: "queued",
    progress: null,
    error: null,
    download_url: null,
    duration_s: null,
    created_at: "2026-12-01T00:00:00Z",
    started_at: null,
    updated_at: "2026-12-01T00:00:00Z",
    finished_at: null,
    ...overrides,
  };
}

function following(overrides: Partial<HighlightsVideo> = {}): HighlightsRender {
  return { phase: "following", video: video(overrides), request: null };
}

function progress(overrides: Partial<Progress> = {}): Progress {
  return {
    stage: "rendering",
    stage_index: 1,
    stage_count: 3,
    stage_fraction: null,
    message: "Rendering the highlights video",
    ...overrides,
  };
}

describe("highlightsStatusOf", () => {
  it("shows the newest finished video when no render is being followed", () => {
    expect(highlightsStatusOf({ phase: "idle" }, null)).toEqual({
      kind: "none",
    });
    expect(highlightsStatusOf({ phase: "idle" }, 42.5)).toEqual({
      kind: "ready",
      durationS: 42.5,
    });
    // 0 is a known duration (not null), so the button is still ready.
    expect(highlightsStatusOf({ phase: "idle" }, 0)).toEqual({
      kind: "ready",
      durationS: 0,
    });
  });

  it("is queued while the request is starting, even if an older video is ready", () => {
    expect(
      highlightsStatusOf({ phase: "starting", request: null }, 42),
    ).toEqual({ kind: "queued" });
    expect(
      highlightsStatusOf({ phase: "starting", request: null }, null),
    ).toEqual({ kind: "queued" });
  });

  it("is queued while the server's render is queued", () => {
    expect(highlightsStatusOf(following({ state: "queued" }), 42)).toEqual({
      kind: "queued",
    });
  });

  it("shows the percent while the render is running", () => {
    // Null before the first progress update.
    expect(
      highlightsStatusOf(following({ state: "running", progress: null }), 42),
    ).toEqual({ kind: "rendering", percent: null });
    // The server's overall estimate is used when present: 0.42 -> 42%.
    expect(
      highlightsStatusOf(
        following({
          state: "running",
          progress: progress({ overall_fraction: 0.42 }),
        }),
        42,
      ),
    ).toEqual({ kind: "rendering", percent: 42 });
    // Without an estimate: stage-based. Stage 2 of 4, half of it done:
    // (1 + 0.5) / 4 = 0.375 -> 37.5%, rounded to 38.
    expect(
      highlightsStatusOf(
        following({
          state: "running",
          progress: progress({
            stage_index: 2,
            stage_count: 4,
            stage_fraction: 0.5,
          }),
        }),
        null,
      ),
    ).toEqual({ kind: "rendering", percent: 38 });
  });

  it("is ready when the followed render is done, with its own duration", () => {
    expect(
      highlightsStatusOf(following({ state: "done", duration_s: 31.25 }), 42),
    ).toEqual({ kind: "ready", durationS: 31.25 });
    // A done render without a duration still counts as ready at 0 s.
    expect(
      highlightsStatusOf(following({ state: "done", duration_s: null }), 42),
    ).toEqual({ kind: "ready", durationS: 0 });
  });

  it("is failed when the followed render failed, even if an older video is ready", () => {
    expect(
      highlightsStatusOf(
        {
          phase: "failed",
          message: "render_failed",
          request: null,
          highlightsId: null,
        },
        42,
      ),
    ).toEqual({ kind: "failed" });
  });

  it("falls back to the finished video for a following render that reports failed", () => {
    // `following` is documented as queued, running or done; a failed one is
    // handled by the `failed` phase, so this only guards the fallback branch.
    expect(highlightsStatusOf(following({ state: "failed" }), null)).toEqual({
      kind: "none",
    });
    expect(highlightsStatusOf(following({ state: "failed" }), 42)).toEqual({
      kind: "ready",
      durationS: 42,
    });
  });
});
