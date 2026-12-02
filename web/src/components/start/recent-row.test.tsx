// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/errors";
import type { JobSummary, ListJobsParams } from "@/lib/api/types";

import { overallPercent, RecentRow } from "./recent-row";

const listJobs = vi.hoisted(() => vi.fn());
const deleteJob = vi.hoisted(() => vi.fn());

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
  return { ...actual, getApiClient: () => ({ listJobs, deleteJob }) };
});

afterEach(() => {
  cleanup();
  listJobs.mockReset();
  deleteJob.mockReset();
});

function summary(overrides: Partial<JobSummary>): JobSummary {
  return {
    job_id: "job_1",
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    title: "Synthetic stream 1",
    broadcaster_id: "9100000001",
    broadcaster_display_name: "user_001",
    duration_s: 360,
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
    created_at: "2026-11-26T15:00:00Z",
    started_at: null,
    updated_at: "2026-11-26T15:00:00Z",
    finished_at: null,
    ...overrides,
  };
}

function page(items: JobSummary[]) {
  return {
    items,
    total: items.length,
    limit: 8,
    offset: 0,
    has_more: false,
    next_cursor: null,
  };
}

/**
 * A tiny library: `rows` are listed (filtered by `q` on the video ID) until deleted; deleting one
 * shows the job `hidden` names behind it, as the server's list does (§ 3.7).
 */
function library(rows: JobSummary[], hidden: Record<string, JobSummary> = {}) {
  let shown = [...rows];
  listJobs.mockImplementation(async (params: ListJobsParams = {}) => {
    const matching = shown.filter(
      (row) =>
        (!params.q || row.video_id.includes(params.q)) &&
        (!params.state || row.state === params.state),
    );
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 20;
    return {
      ...page(matching.slice(offset, offset + limit)),
      total: matching.length,
      has_more: offset + limit < matching.length,
    };
  });
  deleteJob.mockImplementation(async (jobId: string) => {
    const index = shown.findIndex((row) => row.job_id === jobId);
    if (index < 0) throw new Error("not found");
    const behind = hidden[jobId];
    shown = behind
      ? [...shown.slice(0, index), behind, ...shown.slice(index + 1)]
      : shown.filter((row) => row.job_id !== jobId);
    return { job_id: jobId, deleted: true, deleted_files: 0 };
  });
}

describe("RecentRow", () => {
  it("shows the newest analyses with their progress, each opening its job's page", async () => {
    library([
      summary({
        job_id: "job_run",
        title: "Running stream",
        state: "running",
        progress: {
          stage: "computing_features",
          stage_index: 4,
          stage_count: 6,
          stage_fraction: null,
          message: "",
          overall_fraction: 0.56,
          eta_s: 240,
        },
      }),
      summary({
        job_id: "job_q",
        title: "Queued stream",
        state: "queued",
        queue_position: 2,
      }),
      summary({
        job_id: "job_done",
        title: "Done stream",
        thumbnail_url: "https://example.invalid/thumb.jpg",
      }),
      summary({ job_id: "job_bad", title: "Failed stream", state: "failed" }),
    ]);
    render(<RecentRow />);
    const list = await screen.findByRole("list", { name: "Recent analyses" });
    expect(listJobs).toHaveBeenCalledWith({ limit: 8 });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(
      "56% · ~4 min left",
    );
    expect(screen.getByText("Queued · 2nd")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    // Every tile opens its job's page, which shows the progress while it runs.
    for (const [name, id] of [
      ["Done stream", "job_done"],
      ["Running stream", "job_run"],
      ["Queued stream", "job_q"],
    ]) {
      expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(
        `/jobs/${id}/results`,
      );
    }
    expect(
      screen.getByRole("link", { name: /Library/ }).getAttribute("href"),
    ).toBe("/library");
    // Only finished ones can be removed.
    expect(
      screen.getByRole("button", { name: "Remove Done stream" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Remove Failed stream" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Remove Running stream" }),
    ).toBeNull();
  });

  it("draws a cover for a job without a thumbnail", async () => {
    library([summary({ job_id: "job_1", thumbnail_url: null })]);
    const { container } = render(<RecentRow />);
    await screen.findByRole("list", { name: "Recent analyses" });
    // The channel's initial on a tinted wash instead of an empty box.
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("U0")).toBeTruthy();
  });

  it("keeps a cover without a thumbnail clear of its status pill", async () => {
    library([
      summary({
        job_id: "job_bad",
        title: "Failed stream",
        state: "failed",
        broadcaster_display_name: null,
      }),
      summary({ job_id: "job_run", title: "Running stream", state: "running" }),
      summary({
        job_id: "job_q",
        title: "Queued stream",
        state: "queued",
        broadcaster_display_name: null,
      }),
      summary({
        job_id: "job_link",
        title: "Link stream",
        broadcaster_display_name: null,
      }),
    ]);
    render(<RecentRow />);
    await screen.findByRole("list", { name: "Recent analyses" });
    const tile = (name: string) =>
      screen.getByRole("link", { name }).closest("li") as HTMLLIElement;
    // A finished one names what it is; under a pill there's only the wash, so no letters or
    // avatar peek out around the pill.
    expect(within(tile("Link stream")).getByText("Twitch VOD")).toBeTruthy();
    expect(within(tile("Failed stream")).queryByText("Twitch VOD")).toBeNull();
    expect(within(tile("Queued stream")).queryByText("Twitch VOD")).toBeNull();
    expect(within(tile("Running stream")).queryByText("U0")).toBeNull();
    expect(within(tile("Failed stream")).getByText("Failed")).toBeTruthy();
  });

  it("shows the VOD's length on a running or queued cover, as on a finished one", async () => {
    library([
      summary({
        job_id: "job_run",
        title: "Running stream",
        state: "running",
        duration_s: 360,
      }),
      summary({
        job_id: "job_q",
        title: "Queued stream",
        state: "queued",
        duration_s: 5400,
      }),
      summary({ job_id: "job_done", title: "Done stream", duration_s: 300 }),
      summary({
        job_id: "job_unknown",
        title: "Unknown length",
        state: "running",
        duration_s: null,
      }),
    ]);
    render(<RecentRow />);
    await screen.findByRole("list", { name: "Recent analyses" });
    const tile = (name: string) =>
      screen.getByRole("link", { name }).closest("li") as HTMLLIElement;
    expect(within(tile("Running stream")).getByText("6:00")).toBeTruthy();
    expect(within(tile("Queued stream")).getByText("1:30:00")).toBeTruthy();
    expect(within(tile("Done stream")).getByText("5:00")).toBeTruthy();
    expect(within(tile("Unknown length")).queryByText(/^\d+:\d\d$/)).toBeNull();
  });

  it("removes one after a confirm, with the older analysis behind it, and focuses the next tile", async () => {
    const older = summary({
      job_id: "job_old",
      title: "Older analysis",
      created_at: "2026-11-20T15:00:00Z",
    });
    library(
      [
        summary({ job_id: "job_1", title: "Stream one" }),
        summary({
          job_id: "job_2",
          title: "Stream two",
          video_id: "9000000002",
        }),
      ],
      { job_1: older },
    );
    render(<RecentRow />);
    await screen.findByRole("list", { name: "Recent analyses" });

    // Cancel keeps it.
    const trash = screen.getByRole("button", { name: "Remove Stream one" });
    trash.focus();
    fireEvent.click(trash);
    let dialog = screen.getByRole("dialog", { name: "Remove this VOD?" });
    expect(dialog.textContent).toContain(
      "Removes this VOD's analyses and clips from the library. Downloaded chat and audio are kept.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(deleteJob).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trash);

    // Remove deletes it and the older analysis it revealed; focus moves to the next tile.
    fireEvent.click(trash);
    dialog = screen.getByRole("dialog", { name: "Remove this VOD?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteJob.mock.calls.map(([id]) => id)).toEqual([
      "job_1",
      "job_old",
    ]);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("link", { name: "Stream two" }),
      ),
    );
    expect(screen.queryByRole("link", { name: "Stream one" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Older analysis" })).toBeNull();
  });

  it("keeps the dialog open with the server's reason when the remove is refused", async () => {
    library([summary({ job_id: "job_1", title: "Stream one" })]);
    deleteJob.mockRejectedValue(
      new ApiRequestError(409, {
        code: "job_in_progress",
        message: "A clip of this analysis is rendering.",
        details: null,
      }),
    );
    render(<RecentRow />);
    await screen.findByRole("list", { name: "Recent analyses" });
    fireEvent.click(screen.getByRole("button", { name: "Remove Stream one" }));
    const dialog = screen.getByRole("dialog", { name: "Remove this VOD?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "A clip of this analysis is rendering.",
    );
    expect(screen.getByRole("link", { name: "Stream one" })).toBeTruthy();
  });

  it("clears every finished analysis after a confirm that counts VODs, keeping running ones", async () => {
    library(
      [
        summary({ job_id: "job_run", title: "Running", state: "running" }),
        summary({ job_id: "job_1", title: "One" }),
        summary({ job_id: "job_2", title: "Two", video_id: "9000000002" }),
      ],
      {
        job_2: summary({
          job_id: "job_2_old",
          video_id: "9000000002",
          created_at: "2026-11-20T15:00:00Z",
        }),
      },
    );
    render(<RecentRow />);
    await screen.findByRole("list", { name: "Recent analyses" });
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const dialog = screen.getByRole("dialog", { name: "Clear all analyses?" });
    await waitFor(() =>
      expect(dialog.textContent).toMatch(
        /Removes the analyses and clips of 2 VODs from the library\. Downloaded chat and audio are kept\. 1 still running stays\./,
      ),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteJob.mock.calls.map(([id]) => id).sort()).toEqual([
      "job_1",
      "job_2",
      "job_2_old",
    ]);
    expect(
      within(
        screen.getByRole("list", { name: "Recent analyses" }),
      ).getAllByRole("listitem"),
    ).toHaveLength(1);
    // Only the running one is left, and it can't be cleared; focus is on it.
    expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("link", { name: "Running" }),
      ),
    );
  });

  it("offers Clear all when the library has finished analyses beyond the tiles shown", async () => {
    const running = Array.from({ length: 8 }, (_, i) =>
      summary({
        job_id: `job_run_${i}`,
        title: `Running ${i}`,
        state: "running",
        video_id: `91000000${i}`,
      }),
    );
    library([...running, summary({ job_id: "job_old", title: "Old one" })]);
    render(<RecentRow />);
    const list = await screen.findByRole("list", { name: "Recent analyses" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(8);
    expect(screen.getByRole("button", { name: "Clear all" })).toBeTruthy();
  });

  it("is hidden when there are no analyses", async () => {
    listJobs.mockResolvedValue(page([]));
    const { container } = render(<RecentRow />);
    await waitFor(() => expect(listJobs).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelector("section")).toBeNull());
  });

  it("estimates overall progress from the stages without a server estimate", () => {
    expect(
      overallPercent({
        stage: "x",
        stage_index: 4,
        stage_count: 6,
        stage_fraction: 0.5,
        message: "",
      }),
    ).toBe(58);
    expect(overallPercent(null)).toBeNull();
  });
});
