// @vitest-environment jsdom

import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobSummary } from "@/lib/api/types";

import { overallPercent, RecentRow } from "./recent-row";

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
  return { ...actual, getApiClient: () => ({ listJobs }) };
});

afterEach(() => {
  cleanup();
  listJobs.mockReset();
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
    limit: 6,
    offset: 0,
    has_more: false,
    next_cursor: null,
  };
}

describe("RecentRow", () => {
  it("shows the newest analyses with their progress on the thumbnail", async () => {
    listJobs.mockResolvedValue(
      page([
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
        summary({ job_id: "job_done", title: "Done stream" }),
        summary({ job_id: "job_bad", title: "Failed stream", state: "failed" }),
      ]),
    );
    render(<RecentRow />);
    const list = await screen.findByRole("list", { name: "Recent analyses" });
    expect(listJobs).toHaveBeenCalledWith({ limit: 6 });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(
      "56% · ~4 min left",
    );
    expect(screen.getByText("Queued · 2nd")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Done" })).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Done stream" }).getAttribute("href"),
    ).toBe("/jobs/job_done/results");
    expect(
      screen.getByRole("link", { name: "Running stream" }).getAttribute("href"),
    ).toBe("/jobs/job_run");
    expect(
      screen.getByRole("link", { name: /View all/ }).getAttribute("href"),
    ).toBe("/library");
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
