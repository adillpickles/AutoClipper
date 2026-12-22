// @vitest-environment jsdom

// A YouTube video on the start page's Recent row (#376). Its `yt-<id>` video ID is the app's own
// form: a tile without a title or channel yet (queued, or a lookup that failed) names the video
// by its YouTube ID.

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobSummary } from "@/lib/api/types";

import { RecentRow } from "./recent-row";

const listJobs = vi.hoisted(() => vi.fn());

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return { ...actual, getApiClient: () => ({ listJobs, deleteJob: vi.fn() }) };
});

afterEach(() => {
  cleanup();
  listJobs.mockReset();
});

function summary(overrides: Partial<JobSummary>): JobSummary {
  return {
    job_id: "job_1",
    video_id: "yt-AbCdEfGhIjK",
    video_path: null,
    state: "done",
    progress: null,
    title: "A YouTube video",
    broadcaster_id: "UCabcdefghijklmnopqrstuv",
    broadcaster_display_name: "Some Channel",
    duration_s: 634,
    thumbnail_url: null,
    candidate_count: 3,
    result_available: true,
    export_count: 0,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-12-16T15:00:00Z",
    started_at: null,
    updated_at: "2026-12-16T15:00:00Z",
    finished_at: null,
    ...overrides,
  };
}

function show(items: JobSummary[]) {
  listJobs.mockResolvedValue({
    items,
    total: items.length,
    limit: 8,
    offset: 0,
    has_more: false,
    next_cursor: null,
  });
  render(<RecentRow />);
}

const tiles = async () =>
  within(
    await screen.findByRole("list", { name: "Recent analyses" }),
  ).getAllByRole("listitem");

describe("a YouTube video on the Recent row", () => {
  it("shows its title and channel like any other analysis", async () => {
    show([summary({})]);

    const [tile] = await tiles();
    expect(tile.textContent).toContain("A YouTube video");
    expect(tile.textContent).toContain("Some Channel");
    expect(
      within(tile).getByRole("link", { name: /A YouTube video/ }),
    ).toBeTruthy();
  });

  it("names a video without a title yet by its YouTube ID, never as a VOD", async () => {
    show([
      summary({
        state: "failed",
        title: null,
        broadcaster_id: null,
        broadcaster_display_name: null,
        duration_s: null,
        result_available: false,
      }),
    ]);

    const [tile] = await tiles();
    expect(tile.textContent).toContain("YouTube video AbCdEfGhIjK");
    expect(tile.textContent).not.toContain("yt-");
    expect(tile.textContent).not.toContain("VOD");
    // The cover's emblem is hidden behind the failed pill; the remove button names the video.
    expect(
      within(tile).getByRole("button", {
        name: "Remove YouTube video AbCdEfGhIjK",
      }),
    ).toBeTruthy();
  });

  it("asks to remove a video, not a VOD", async () => {
    show([summary({})]);

    const [tile] = await tiles();
    fireEvent.click(
      within(tile).getByRole("button", { name: "Remove A YouTube video" }),
    );
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByRole("heading", { name: "Remove this video?" }),
    ).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Removes this video's analyses and clips from the library.",
    );
  });

  it("keeps a Twitch VOD's words", async () => {
    show([
      summary({
        video_id: "9000000001",
        title: null,
        broadcaster_display_name: null,
      }),
    ]);

    const [tile] = await tiles();
    expect(tile.textContent).toContain("VOD 9000000001");
    fireEvent.click(
      within(tile).getByRole("button", { name: "Remove VOD 9000000001" }),
    );
    expect(
      within(screen.getByRole("dialog")).getByRole("heading", {
        name: "Remove this VOD?",
      }),
    ).toBeTruthy();
  });
});
