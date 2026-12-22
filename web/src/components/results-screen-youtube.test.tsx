// @vitest-environment jsdom

// The results page for a YouTube video (#376): no chat, no viewer clips, and not a "VOD".

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ResultsScreen } from "@/components/results-screen";
import type { AnalysisResult } from "@/lib/api/types";
import { makeJob, makeSummary, startAt } from "@/test/results-page";

const params = vi.hoisted(() => ({ jobId: "job_1" }));

const api = vi.hoisted(() => ({
  getJob: vi.fn(),
  getJobStatuses: vi.fn(),
  getHealth: vi.fn(),
  getResult: vi.fn(),
  getCandidateMedia: vi.fn(),
  createExport: vi.fn(),
  getExport: vi.fn(),
  createHighlights: vi.fn(),
  getHighlights: vi.fn(),
  getArchiveStatus: vi.fn(),
  resolveUrl: vi.fn((url: string) => url),
  reanalyzeJob: vi.fn(),
}));

vi.mock("next/navigation", async () => {
  const { useTestPathname, useTestSearchParams } =
    await import("@/test/results-page");
  return {
    useParams: () => params,
    useRouter: () => ({ push: vi.fn() }),
    usePathname: useTestPathname,
    useSearchParams: useTestSearchParams,
  };
});

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 20,
  getApiClient: () => api,
}));

vi.mock("@/lib/clip-poster", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  clipPoster: () => new Promise<string>(() => undefined),
}));

const VIDEO_ID = "yt-AbCdEfGhIjK";

/** A YouTube video's result, as the pipeline writes it: no chat, `n_viewer_clips_total` 0. */
const EMPTY: AnalysisResult = {
  schema_version: "1.2",
  generated_at: "2026-12-16T12:00:00Z",
  vod: {
    video_id: VIDEO_ID,
    title: "A YouTube video",
    broadcaster_id: "UCabcdefghijklmnopqrstuv",
    broadcaster_display_name: "Some Channel",
    duration_s: 634,
    created_at: "2026-12-01T18:00:00Z",
  },
  scorer: { kind: "heuristic", name: "most_replayed", run_id: null },
  n_viewer_clips_total: 0,
  warnings: [],
  candidates: [],
};

const MISSING_CURVE = {
  code: "most_replayed_missing",
  message:
    "YouTube has no Most replayed data for this video, so its loudest moments are ranked.",
};

function open(result: AnalysisResult, path = "/jobs/job_1/results") {
  startAt(path);
  api.getResult.mockResolvedValue(result);
  render(<ResultsScreen />);
}

beforeEach(() => {
  window.localStorage.clear();
  api.getJob.mockResolvedValue(makeJob({ video_id: VIDEO_ID }));
  api.getJobStatuses.mockResolvedValue([
    makeSummary({
      video_id: VIDEO_ID,
      title: "A YouTube video",
      broadcaster_id: "UCabcdefghijklmnopqrstuv",
      broadcaster_display_name: "Some Channel",
      candidate_count: 0,
    }),
  ]);
  api.getHealth.mockResolvedValue({
    status: "ok",
    schema_version: "1.2",
    job_runner: "pipeline",
    captions_available: true,
  });
  api.getArchiveStatus.mockRejectedValue(new Error("none"));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("a YouTube video's results with nothing ranked", () => {
  it("doesn't blame chat or viewer clips, which a YouTube video never has", async () => {
    open(EMPTY);

    expect(await screen.findByText("No moments stood out")).toBeTruthy();
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/chat/i);
    expect(text).not.toMatch(/clipped/i);
    expect(text).not.toContain("VOD");
    expect(text).toContain(
      "No part of this video was replayed much more than the rest, so there's nothing to rank.",
    );
    expect(
      screen.getByRole("link", { name: "Try another video" }),
    ).toBeTruthy();
  });

  it("says nothing could be ranked from what there was when the curve was missing", async () => {
    open({ ...EMPTY, warnings: [MISSING_CURVE] });

    expect(await screen.findByText("No moments stood out")).toBeTruthy();
    expect(
      screen.getByText(
        "Nothing could be ranked from the signals that were available for this video.",
      ),
    ).toBeTruthy();
    // The reason is behind the warnings icon, in the server's words.
    fireEvent.click(screen.getByRole("button", { name: "1 warning" }));
    expect(
      screen.getByRole("dialog", { name: "Warnings" }).textContent,
    ).toContain("YouTube has no Most replayed data for this video");
  });

  it("keeps the Twitch wording for a Twitch VOD", async () => {
    api.getJob.mockResolvedValue(makeJob());
    api.getJobStatuses.mockResolvedValue([makeSummary({ candidate_count: 0 })]);
    open({ ...EMPTY, vod: { ...EMPTY.vod, video_id: "9000000001" } });

    expect(
      await screen.findByText(
        "Chat and audio stayed steady and nobody clipped this VOD, so there's nothing to rank.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Try another VOD" })).toBeTruthy();
  });
});

describe("a YouTube video's results header", () => {
  it("links to the video on YouTube and calls it a video", async () => {
    open(EMPTY, "/jobs/job_1/results?reused=1");

    const watch = await screen.findByRole("link", {
      name: "Watch the video on YouTube",
    });
    expect(watch.getAttribute("href")).toBe(
      "https://www.youtube.com/watch?v=AbCdEfGhIjK",
    );
    expect(screen.getByTestId("reused-note").textContent).toContain(
      "These are the clips from your earlier analysis of this video.",
    );
  });

  it("names an untitled video by its YouTube ID, without the app's own prefix", async () => {
    open({ ...EMPTY, vod: { ...EMPTY.vod, title: "" } });

    const heading = await screen.findByRole("heading", {
      level: 1,
      name: "YouTube video AbCdEfGhIjK",
    });
    expect(heading.textContent).toBe("YouTube video AbCdEfGhIjK");
  });
});

describe("a YouTube video's results toolbar wiring", () => {
  const CANDIDATE = {
    candidate_id: "c001",
    rank: 1,
    score: 0.9,
    start_s: 30,
    end_s: 60,
    source: "discovered" as const,
    n_viewer_clips: 0,
    top_signals: ["audio_rms_max_z"],
    title: "Replayed moment",
    display_score: 88,
  };

  it("explains Most replayed ranking for a most_replayed result", async () => {
    api.getCandidateMedia.mockRejectedValue(new Error("none"));
    open({ ...EMPTY, candidates: [CANDIDATE] });

    const tip = await screen.findByRole("button", {
      name: "How clips are ranked",
    });
    fireEvent.click(tip);
    expect(document.body.textContent).toContain(
      "The rank comes from YouTube's Most replayed data",
    );
  });

  it("explains loudness ranking when a YouTube result fell back to loudness", async () => {
    api.getCandidateMedia.mockRejectedValue(new Error("none"));
    open({
      ...EMPTY,
      scorer: { kind: "heuristic", name: "loudness", run_id: null },
      warnings: [MISSING_CURVE],
      candidates: [CANDIDATE],
    });

    const tip = await screen.findByRole("button", {
      name: "How clips are ranked",
    });
    fireEvent.click(tip);
    expect(document.body.textContent).toContain(
      "YouTube has no Most replayed data for this video, so its loudest moments come first.",
    );
  });
});
