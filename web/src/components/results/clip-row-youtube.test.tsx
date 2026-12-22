// @vitest-environment jsdom

// A clip row for a YouTube video (#376), which has no chat or viewer clips, and the AI helper's
// summary (#385), which is text from a model and must show as plain text.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ClipGrid } from "@/components/results/clip-grid";
import { ClipRow } from "@/components/results/clip-row";
import type { Candidate } from "@/lib/api/types";
import { PENDING_CLIP, type ClipExport } from "@/lib/clip-export";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/clip-poster", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/clip-poster")>(
      "@/lib/clip-poster",
    );
  return { ...actual, clipPoster: () => new Promise<string>(() => {}) };
});

const YOUTUBE_VOD = {
  video_id: "yt-AbCdEfGhIjK",
  broadcaster_display_name: "Some Channel",
  created_at: "2026-10-12T18:00:00Z",
};

const TWITCH_VOD = { ...YOUTUBE_VOD, video_id: "9000000001" };

const NO_CHAT =
  "YouTube videos have no chat replay here, so the score leaves chat out";
const NO_CLIPS =
  "YouTube videos have no viewer clips, so the score leaves them out";

/** A moment ranked by YouTube's Most replayed curve, as the pipeline writes it. */
const REPLAYED: Candidate = {
  candidate_id: "c001",
  rank: 1,
  score: 0.92,
  start_s: 3718.4,
  end_s: 3748,
  source: "discovered",
  n_viewer_clips: 0,
  top_signals: ["audio_rms_max_z"],
  title: "Most replayed moment",
  reason: "One of the most replayed parts of the video",
  signal_details: [
    {
      kind: "most_replayed",
      label: "Most replayed",
      detail: "Replayed 92% as often as the video's most replayed part",
    },
  ],
  display_score: 88,
  grades: {
    chat: { grade: null, note: NO_CHAT },
    audio: { grade: "C", note: "A little louder than usual" },
    viewer_clips: { grade: null, note: NO_CLIPS },
    most_replayed: {
      grade: "A",
      note: "One of the most replayed parts of the video",
    },
  },
};

/** The same video without the curve: ranked by loudness, so only Audio is graded. */
const LOUD: Candidate = {
  ...REPLAYED,
  title: "Loud moment",
  reason: "The audio got loud",
  signal_details: [],
  grades: {
    chat: { grade: null, note: NO_CHAT },
    audio: { grade: "B", note: "Clearly louder than usual for this video" },
    viewer_clips: { grade: null, note: NO_CLIPS },
    most_replayed: null,
  },
};

function renderRow(
  candidate: Candidate,
  variant: "list" | "dialog" = "list",
  vod = YOUTUBE_VOD,
  clip: ClipExport = PENDING_CLIP,
) {
  return render(
    <ClipRow
      jobId="job_1"
      candidate={candidate}
      score={88}
      clip={clip}
      vod={vod}
      warnings={[]}
      clipContext={{ youtube: vod === YOUTUBE_VOD, n_viewer_clips_total: 0 }}
      onRetry={vi.fn()}
      variant={variant}
    />,
  );
}

const gradeLabels = () =>
  [
    ...screen
      .getByRole("list", { name: "Grades" })
      .querySelectorAll("li [data-grade], li[data-grade]"),
  ].map((item) => item.getAttribute("data-grade"));

afterEach(cleanup);

describe("a YouTube video's clip row", () => {
  it("grades Most replayed and Audio, with no Chat or Viewer clips to leave empty", () => {
    renderRow(REPLAYED);

    const grades = screen.getByRole("list", { name: "Grades" });
    expect(grades.textContent).toContain("Most replayed");
    expect(grades.textContent).toContain("Audio");
    expect(grades.textContent).not.toContain("Chat");
    expect(grades.textContent).not.toContain("Viewer clips");
    expect(gradeLabels()).toEqual(["A", "C"]);
  });

  it("shows only Audio when the video has no Most replayed curve", () => {
    renderRow(LOUD, "dialog");

    const grades = screen.getByRole("list", { name: "Grades" });
    expect(grades.querySelectorAll("li")).toHaveLength(1);
    expect(grades.textContent).toContain("Audio");
    expect(grades.textContent).not.toContain("Chat");
    expect(grades.textContent).not.toContain("not available");
  });

  it("names the video, not the stream, on its clip player", () => {
    const done: ClipExport = {
      kind: "export",
      export: {
        export_id: "exp_1",
        job_id: "job_1",
        candidate_id: "c001",
        video_id: "yt-AbCdEfGhIjK",
        start_s: 3718.4,
        end_s: 3748,
        layout: "center_crop",
        captions: true,
        state: "done",
        progress: null,
        error: null,
        download_url: "/api/v1/exports/exp_1/file",
        created_at: "2026-10-12T18:00:00Z",
        started_at: null,
        updated_at: "2026-10-12T18:00:00Z",
        finished_at: null,
      },
      url: "http://127.0.0.1:8000/api/v1/exports/exp_1/file",
    };

    renderRow(REPLAYED, "list", YOUTUBE_VOD, done);
    expect(
      screen.getByLabelText(/^Clip 1, 1:01:58–1:02:28 in the video$/),
    ).toBeTruthy();
    cleanup();

    renderRow(REPLAYED, "list", TWITCH_VOD, done);
    expect(
      screen.getByLabelText(/^Clip 1, 1:01:58–1:02:28 in the stream$/),
    ).toBeTruthy();
  });

  it("links the title to the moment on YouTube, in whole seconds", () => {
    renderRow(REPLAYED);

    const title = screen.getByRole("link", { name: "Most replayed moment" });
    expect(title.getAttribute("href")).toBe(
      "https://www.youtube.com/watch?v=AbCdEfGhIjK&t=3718s",
    );
    expect(title.getAttribute("rel")).toBe("noreferrer");
    // What the link does, for screen readers, names YouTube.
    const described = title.getAttribute("aria-describedby");
    expect(document.getElementById(described!)?.textContent).toBe(
      "Watch on YouTube from 1:01:58",
    );
  });
});

describe("the AI helper's summary on a clip", () => {
  const MARKUP =
    '<img src=x onerror="alert(1)"><b>bold</b> & <script>x</script>';

  it.each(["list", "dialog"] as const)(
    "shows markup in a summary as plain text in the %s",
    (variant) => {
      const { container } = renderRow(
        { ...REPLAYED, ai_summary: MARKUP },
        variant,
        TWITCH_VOD,
      );

      expect(screen.getByText(MARKUP)).toBeTruthy();
      const row = container.querySelector('[data-testid="clip-row"]')!;
      expect(row.querySelector("img[src='x']")).toBeNull();
      expect(row.querySelector("b")).toBeNull();
      expect(row.querySelector("script")).toBeNull();
    },
  );

  it("wraps a long summary with no spaces instead of widening the row", () => {
    const long = "a".repeat(400);
    renderRow({ ...REPLAYED, ai_summary: long }, "list", TWITCH_VOD);
    expect(screen.getByText(long).className).toContain("break-words");
    cleanup();

    renderRow({ ...REPLAYED, ai_summary: long }, "dialog", TWITCH_VOD);
    expect(screen.getByText(long).className).toContain("break-words");
    // The measured reason under it wraps too.
    expect(screen.getByTestId("clip-measured-reason").className).toContain(
      "break-words",
    );
  });

  it("wraps a long summary in the grid's tooltip too", () => {
    const long = "b".repeat(400);
    render(
      <ClipGrid
        jobId="job_1"
        candidates={[{ ...REPLAYED, ai_summary: long }]}
        scores={new Map([["c001", 88]])}
        clips={{}}
        vod={TWITCH_VOD}
        backdrop={null}
        onOpen={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    // The tooltip's text is also the tile's description for screen readers.
    const described = screen.getByText(long);
    expect(described.closest(".break-words")).not.toBeNull();
    expect(document.querySelector("img[src='x']")).toBeNull();
  });
});
