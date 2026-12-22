// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LIBRARY_LAYOUT_KEY } from "@/components/library/layout-store";
import { LibraryView } from "@/components/library-view";
import { ToastProvider } from "@/components/ui/toast";
import { ApiRequestError, POLL_INTERVAL_MS } from "@/lib/api/client";
import { JOBS_CHANGED_EVENT } from "@/lib/api/events";
import { jobChannels, matchesChannel } from "@/lib/api/job-channels";
import { createMockClient, resetMockStore } from "@/lib/api/mock";
import type {
  DeleteJobResponse,
  Job,
  JobListResponse,
  JobRenderSummary,
  JobSummary,
  ListJobChannelsParams,
  ListJobsParams,
} from "@/lib/api/types";
import { formatLocalDate } from "@/lib/format";
import { countByState, matchesQuery, type StatusCounts } from "@/lib/library";

const state = vi.hoisted(() => ({
  listJobs: vi.fn(),
  listJobChannels: vi.fn(),
  getJobStatuses: vi.fn(),
  deleteJob: vi.fn(),
  reanalyzeJob: vi.fn(),
  getJob: vi.fn(),
  loadStatusCounts: vi.fn(),
  push: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => state.searchParams,
  useRouter: () => ({ push: state.push }),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({
      listJobs: state.listJobs,
      listJobChannels: state.listJobChannels,
      getJobStatuses: state.getJobStatuses,
      deleteJob: state.deleteJob,
      reanalyzeJob: state.reanalyzeJob,
      getJob: state.getJob,
    }),
  };
});

// The chips' counts are their own requests (tested in lib/library.test.ts); keeping them out
// of `listJobs` lets these tests follow the list's requests one by one.
vi.mock("@/lib/library", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/library")>("@/lib/library");
  return {
    ...actual,
    loadStatusCounts: (q: string, channel: string | null = null) =>
      state.loadStatusCounts(q, channel),
  };
});

const NO_COUNTS: StatusCounts = {
  all: 0,
  running: 0,
  queued: 0,
  done: 0,
  failed: 0,
};

function makeSummary(overrides: Partial<JobSummary>): JobSummary {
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
    export_count: 2,
    missing_export_count: 0,
    highlights_count: 1,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-11-26T15:00:00Z",
    started_at: "2026-11-26T15:00:01Z",
    updated_at: "2026-11-26T15:02:00Z",
    finished_at: "2026-11-26T15:02:00Z",
    queue_position: null,
    broadcaster_login: "user_001",
    profile_image_url: null,
    ...overrides,
  };
}

function page(
  items: JobSummary[],
  { total = items.length, nextCursor = null as string | null, limit = 20 } = {},
): JobListResponse {
  return {
    items,
    total,
    limit,
    offset: 0,
    has_more: nextCursor !== null,
    next_cursor: nextCursor,
  };
}

/**
 * Answer the list, channel and count requests like the server over `all` (newest first): the
 * `q`, `state` and `channel` filters, cursor pages and the channel list (§ 3.7, § 3.7a).
 */
function serveLibrary(all: JobSummary[]) {
  const matching = (params?: ListJobsParams) =>
    all.filter(
      (job) =>
        (!params?.state || job.state === params.state) &&
        (!params?.channel || matchesChannel(job, params.channel)) &&
        matchesQuery(job, params?.q ?? ""),
    );
  state.listJobs.mockImplementation((params?: ListJobsParams) => {
    const rows = matching(params);
    const start = params?.before ? Number(params.before) : 0;
    const limit = params?.limit ?? 20;
    const items = rows.slice(start, start + limit);
    const end = start + items.length;
    return Promise.resolve(
      page(items, {
        total: rows.length,
        nextCursor: end < rows.length ? String(end) : null,
        limit,
      }),
    );
  });
  state.listJobChannels.mockImplementation((params?: ListJobChannelsParams) =>
    Promise.resolve(
      jobChannels(
        matching({ q: params?.q, state: params?.state }),
        params?.jobs_per_channel ?? 0,
      ),
    ),
  );
  state.loadStatusCounts.mockImplementation(
    (q: string, channel: string | null) =>
      Promise.resolve(
        countByState(matching({ q, channel: channel ?? undefined })),
      ),
  );
}

function history(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeSummary({ job_id: `job_${index + 1}`, title: `Stream ${index + 1}` }),
  );
}

/** A delete as the server answers it once it removes a VOD's whole Library row. */
function finishDelete(jobId: string, deletedFiles = 0): DeleteJobResponse {
  return {
    job_id: jobId,
    deleted: true,
    deleted_files: deletedFiles,
    deleted_job_ids: [jobId],
  } as DeleteJobResponse;
}

function renderJob(state_: "queued" | "running"): JobRenderSummary {
  return {
    render_id: `exp_${state_}`,
    kind: "export",
    candidate_id: "c001",
    state: state_,
    file_available: false,
    download_url: null,
    duration_s: 30,
    created_at: "2026-11-26T15:01:00Z",
    finished_at: null,
  };
}

function jobs() {
  return screen.getByRole("list", { name: "Analyses" });
}

function tiles() {
  return within(jobs()).getAllByRole("listitem");
}

function link(name: string) {
  return screen.getByRole("link", { name });
}

/** What screen readers hear about a job's status when its link is focused: its description. */
function statusOf(element: HTMLElement): string | null {
  const id = element.getAttribute("aria-describedby");
  return id ? (document.getElementById(id)?.textContent ?? null) : null;
}

/** The links that open each tile or row (not the channel links beside them). */
function openLinks() {
  return within(jobs())
    .getAllByRole("link")
    .filter((element) => element.hasAttribute("aria-describedby"));
}

/** Every tile's or row's status, in order. */
function statuses() {
  return openLinks().map(statusOf);
}

function channelJob(
  id: string,
  overrides: Partial<JobSummary> = {},
): JobSummary {
  return makeSummary({
    job_id: id,
    title: `user_002 ${id}`,
    broadcaster_id: "1",
    broadcaster_display_name: "user_002",
    broadcaster_login: "user_002",
    profile_image_url: "https://example.test/user_002.png",
    ...overrides,
  });
}

function openMenu(title: string, item: string) {
  fireEvent.click(
    screen.getByRole("button", { name: `More actions for ${title}` }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

/**
 * Delete from a tile's or row's trash button. The dialog speaks of an analysis until a delete's
 * answer has said the server removes whole rows, then of a VOD.
 */
function openDelete(title: string) {
  fireEvent.click(screen.getByRole("button", { name: `Delete ${title}` }));
  return within(
    screen.getByRole("dialog", { name: /^Delete this (analysis|VOD)\?$/ }),
  );
}

function chip(name: RegExp) {
  return within(
    screen.getByRole("radiogroup", { name: "Filter by status" }),
  ).getByRole("radio", { name });
}

function viewOption(name: string) {
  return within(screen.getByRole("radiogroup", { name: "View" })).getByRole(
    "radio",
    { name, exact: true } as never,
  );
}

async function tickPoll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  });
}

describe("LibraryView", () => {
  beforeEach(() => {
    state.searchParams = new URLSearchParams();
    state.loadStatusCounts.mockResolvedValue(NO_COUNTS);
    window.localStorage.clear();
    window.history.replaceState(null, "", "/library");
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.resetAllMocks();
  });

  it("shows a loading skeleton, then the empty state with the one Analyze a VOD button", async () => {
    let resolveList: ((res: JobListResponse) => void) | undefined;
    state.listJobs.mockImplementation(
      () =>
        new Promise<JobListResponse>((resolve) => {
          resolveList = resolve;
        }),
    );

    render(<LibraryView />);
    expect(screen.getByLabelText("Loading library…")).toBeTruthy();

    await act(async () => {
      resolveList?.(page([]));
    });

    expect(screen.getByText("No analyses yet")).toBeTruthy();
    const analyze = screen.getAllByRole("link", { name: "Analyze a VOD" });
    expect(analyze).toHaveLength(1);
    expect(analyze[0].getAttribute("href")).toBe("/");
    // Nothing to search or filter in an empty library.
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "Library" }),
    ).toBeTruthy();
  });

  it("shows an error state with Try again when loading fails", async () => {
    state.listJobs.mockRejectedValueOnce(new TypeError("Network error"));

    render(<LibraryView />);
    expect(await screen.findByText("Couldn't load the library")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Can't reach the server. Check that AutoClipper is running, then try again.",
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    state.listJobs.mockResolvedValueOnce(page([makeSummary({})]));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Synthetic stream 1")).toBeTruthy();
  });

  it("shows each job's state on its tile and opens results or the job page", async () => {
    state.loadStatusCounts.mockResolvedValue({
      all: 4,
      running: 1,
      queued: 1,
      done: 1,
      failed: 1,
    });
    state.listJobs.mockResolvedValueOnce(
      page([
        makeSummary({
          job_id: "job_run",
          video_id: "9000000010",
          video_path: "C:\\Videos\\friday_vod.mp4",
          state: "running",
          progress: {
            stage: "downloading_audio",
            stage_index: 4,
            stage_count: 6,
            stage_fraction: 0.5,
            message: "Downloading audio",
            overall_fraction: 0.56,
            eta_s: 240,
          },
          title: null,
          broadcaster_id: null,
          broadcaster_display_name: null,
          broadcaster_login: null,
          duration_s: null,
          candidate_count: null,
          result_available: false,
          export_count: 0,
          highlights_count: 0,
          finished_at: null,
        }),
        makeSummary({
          job_id: "job_queued",
          video_id: "9000000002",
          title: "Synthetic stream 2",
          state: "queued",
          queue_position: 2,
          result_available: false,
        }),
        makeSummary({
          job_id: "job_done",
          state: "done",
          warning_count: 1,
          thumbnail_url: "https://example.test/thumb.jpg",
        }),
        makeSummary({
          job_id: "job_int",
          video_id: "9000000009",
          state: "failed",
          title: null,
          broadcaster_id: null,
          broadcaster_display_name: null,
          broadcaster_login: null,
          duration_s: null,
          candidate_count: null,
          result_available: false,
          export_count: 0,
          highlights_count: 0,
          error: {
            code: "interrupted",
            message:
              "The server stopped while this analysis was running. Analyze the VOD again.",
            details: null,
          },
        }),
      ]),
    );

    render(<LibraryView />);

    const running = await screen.findByRole("link", { name: "friday_vod.mp4" });
    // Every job opens its job page: the progress while it runs, the results once done.
    expect(running.getAttribute("href")).toBe("/jobs/job_run/results");
    // The cover's pill draws the status; the link's description says it.
    expect(screen.getByText("56% · ~4 min left")).toBeTruthy();
    expect(statusOf(running)).toBe("Running, 56%, about 4 minutes left");
    expect(screen.queryByRole("progressbar")).toBeNull();

    const queued = link("Synthetic stream 2");
    expect(queued.getAttribute("href")).toBe("/jobs/job_queued/results");
    // Short on a tile; the results page says "in line".
    expect(screen.getByText("Queued · 2nd")).toBeTruthy();
    expect(screen.queryByText("Queued · 2nd in line")).toBeNull();
    expect(statusOf(queued)).toBe("Queued, 2nd in line");

    const done = link("Synthetic stream 1");
    expect(done.getAttribute("href")).toBe("/jobs/job_done/results");
    expect(statusOf(done)).toBe("Done");
    const doneTile = done.closest("li") as HTMLLIElement;
    expect(within(doneTile).queryByRole("img")).toBeNull();
    expect(within(doneTile).getByText("user_001")).toBeTruthy();
    expect(within(doneTile).getByText("6:00")).toBeTruthy();
    // A finished analysis says so on its cover: a check and "Done", not a dot alone.
    expect(within(doneTile).getByTestId("job-done-mark").textContent).toBe(
      "Done",
    );
    for (const other of [running, queued]) {
      expect(
        within(other.closest("li") as HTMLLIElement).queryByTestId(
          "job-done-mark",
        ),
      ).toBeNull();
    }
    // Warnings are in Details, not on the tile.
    expect(within(doneTile).queryByText(/warning/i)).toBeNull();

    const failed = link("VOD 9000000009");
    expect(failed.getAttribute("href")).toBe("/jobs/job_int/results");
    expect(statusOf(failed)).toBe("Interrupted");
    const failedTile = failed.closest("li") as HTMLLIElement;
    expect(
      within(failedTile).getByText("Interrupted", {
        selector: "span:not([hidden])",
      }),
    ).toBeTruthy();
    // Without a thumbnail the cover still takes the failed tint, not a plain gray.
    expect(within(failedTile).getByTestId("failed-cover")).toBeTruthy();

    expect(chip(/running/i).textContent).toBe("Running1");
    expect(screen.getByText("4 analyses")).toBeTruthy();
  });

  it("lists a VOD analyzed twice once, with one set of exports (#186)", async () => {
    resetMockStore();
    let now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const mock = createMockClient(() => now);
    const first = await mock.createJob({ vod: "9000000001" });
    now += 60_000;
    const exportRequest = {
      job_id: first.job.job_id,
      candidate_id: "c001",
      start_s: 115.5,
      end_s: 150.0,
      layout: "center_crop" as const,
      captions: false,
    };
    await mock.createExport(exportRequest);
    now += 60_000;
    // Analyze the same VOD again and open its results again.
    const second = await mock.createJob({ vod: "twitch.tv/videos/9000000001" });
    await mock.createExport(exportRequest);
    expect(second.job.job_id).toBe(first.job.job_id);
    state.listJobs.mockImplementation((params) => mock.listJobs(params));
    state.getJob.mockImplementation((jobId: string) => mock.getJob(jobId));

    render(<LibraryView />);

    await screen.findByRole("list", { name: "Analyses" });
    expect(tiles()).toHaveLength(1);
    expect(
      screen
        .getByRole("link", { name: "Synthetic stream 1" })
        .getAttribute("href"),
    ).toBe(`/jobs/${first.job.job_id}/results`);

    openMenu("Synthetic stream 1", "Details");
    const details = within(screen.getByRole("dialog"));
    const exported = details.getByText("Exported clips").nextElementSibling;
    expect(exported?.textContent).toBe("1");
    // A downloaded VOD has no local file to name (nor has an upload).
    expect(details.queryByText("File")).toBeNull();
  });

  it("polls only while jobs are running, moves the counts, and stops once all finish", async () => {
    vi.useFakeTimers();
    state.loadStatusCounts.mockResolvedValue({
      ...NO_COUNTS,
      all: 1,
      running: 1,
    });
    state.listJobs.mockResolvedValueOnce(
      page([
        makeSummary({
          job_id: "job_run",
          state: "running",
          progress: {
            stage: "fetching_clips",
            stage_index: 2,
            stage_count: 6,
            stage_fraction: null,
            message: "Fetching viewer clips",
          },
          candidate_count: null,
          result_available: false,
          export_count: 0,
          highlights_count: 0,
        }),
      ]),
    );
    state.getJobStatuses.mockResolvedValueOnce([
      makeSummary({ job_id: "job_run", state: "done" }),
    ]);

    // Render inside act so the first page has loaded when act returns, rather than counting on
    // one microtask tick being enough (#254). (`findBy…` can't be used here: it drains with a
    // `setTimeout(0)`, which Vitest's fake timers hold forever.)
    await act(async () => {
      render(<LibraryView />);
    });
    // One of six stages finished.
    expect(statusOf(link("Synthetic stream 1"))).toBe("Running, 17%");
    expect(state.getJobStatuses).not.toHaveBeenCalled();

    await tickPoll();
    expect(statusOf(link("Synthetic stream 1"))).toBe("Done");
    expect(state.getJobStatuses).toHaveBeenCalledExactlyOnceWith(["job_run"]);
    expect(chip(/running/i).textContent).toBe("Running0");
    expect(chip(/done/i).textContent).toBe("Done1");

    // No further polling once nothing is queued or running.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(1);
    expect(state.listJobs).toHaveBeenCalledTimes(1);
  });

  it("keeps polling a channel's row saved under an older login without reloading the page", async () => {
    vi.useFakeTimers();
    // The server lists a renamed channel's older rows under its new login (§ 3.7).
    state.searchParams = new URLSearchParams("channel=new_name");
    const running = makeSummary({
      job_id: "job_old_login",
      state: "running",
      broadcaster_id: "555",
      broadcaster_login: "old_name",
      result_available: false,
    });
    state.listJobs.mockResolvedValueOnce(page([running]));
    state.getJobStatuses
      .mockResolvedValueOnce([running])
      .mockResolvedValueOnce([{ ...running, state: "done" as const }]);

    await act(async () => {
      render(<LibraryView />);
    });
    await tickPoll();
    await tickPoll();
    expect(state.getJobStatuses).toHaveBeenCalledTimes(2);
    // Updated in place: the row's older login doesn't count as leaving the channel.
    expect(state.listJobs).toHaveBeenCalledTimes(1);
    expect(statusOf(link("Synthetic stream 1"))).toBe("Done");
  });

  it.each([
    ["paged", ""],
    ["channel", "state=running&channel=user_001"],
  ])(
    "retries a failed Library row takeover reload in the %s view",
    async (_, query) => {
      vi.useFakeTimers();
      state.searchParams = new URLSearchParams(query);
      const finished = makeSummary({ job_id: "job_previous" });
      const next = {
        ...finished,
        job_id: "job_new",
        state: "running" as const,
      };
      const takeover = { ...finished, library_row_job_id: next.job_id };
      state.listJobs
        .mockResolvedValueOnce(page([{ ...finished, state: "running" }]))
        .mockRejectedValueOnce(new TypeError("Network error"))
        .mockResolvedValueOnce(page([next]));
      state.getJobStatuses
        .mockResolvedValueOnce([takeover])
        .mockResolvedValueOnce([takeover])
        .mockResolvedValueOnce([next]);

      await act(async () => {
        render(<LibraryView />);
      });

      await tickPoll();
      expect(state.listJobs).toHaveBeenCalledTimes(2);
      expect(link("Synthetic stream 1").getAttribute("href")).toBe(
        "/jobs/job_previous/results",
      );

      await tickPoll();
      expect(link("Synthetic stream 1").getAttribute("href")).toBe(
        "/jobs/job_new/results",
      );
      expect(statusOf(link("Synthetic stream 1"))).toBe("Running");

      await tickPoll();
      expect(state.getJobStatuses).toHaveBeenLastCalledWith([next.job_id]);
    },
  );

  it("searches as you type and offers to clear filters when nothing matches", async () => {
    vi.useFakeTimers();
    state.listJobs
      .mockResolvedValueOnce(page(history(2)))
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page(history(2)));

    await act(async () => {
      render(<LibraryView />);
    });
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search analyses" }),
      {
        target: { value: "  missing " },
      },
    );
    expect(state.listJobs).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(state.listJobs).toHaveBeenNthCalledWith(2, {
      limit: 20,
      before: undefined,
      q: "missing",
      state: undefined,
    });
    expect(state.loadStatusCounts).toHaveBeenLastCalledWith("missing", null);
    expect(screen.getByText("No matching analyses")).toBeTruthy();
    expect(state.getJobStatuses).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    });
    expect(state.listJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ q: undefined, state: undefined }),
    );
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(tiles()).toHaveLength(2);
  });

  it("filters by status chip and keeps the filter in the URL", async () => {
    state.listJobs
      .mockResolvedValueOnce(page(history(2)))
      .mockResolvedValueOnce(page([]));

    render(<LibraryView />);
    await screen.findByText("Stream 1");
    await act(async () => {
      fireEvent.click(chip(/failed/i));
    });

    expect(state.listJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "failed", before: undefined }),
    );
    expect(window.location.search).toBe("?state=failed");
    expect(chip(/failed/i).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("No matching analyses")).toBeTruthy();
  });

  it("starts from ?state= (the sidebar's running-jobs link)", async () => {
    state.searchParams = new URLSearchParams("state=queued");
    state.listJobs.mockResolvedValueOnce(page([]));

    render(<LibraryView />);
    expect(await screen.findByText("No matching analyses")).toBeTruthy();
    expect(state.listJobs).toHaveBeenCalledWith(
      expect.objectContaining({ state: "queued" }),
    );
    expect(chip(/queued/i).getAttribute("aria-checked")).toBe("true");
  });

  it("paginates with Load more", async () => {
    const all = history(21);
    state.listJobs
      .mockResolvedValueOnce(
        page(all.slice(0, 20), { total: 21, nextCursor: "after-first" }),
      )
      .mockResolvedValueOnce(page(all.slice(20), { total: 21 }));

    render(<LibraryView />);
    expect(await screen.findByText("Stream 1")).toBeTruthy();
    expect(screen.getByText("Showing 20 of 21")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    expect(state.listJobs).toHaveBeenNthCalledWith(2, {
      limit: 20,
      before: "after-first",
      q: undefined,
      state: undefined,
    });
    expect(screen.getByText("Stream 21")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("confirms deletion, explains what is removed on disk, and supports delete_exports", async () => {
    state.listJobs.mockResolvedValueOnce(
      page([
        makeSummary({
          job_id: "job_del",
          video_path: "/videos/my_stream.mp4",
          export_count: 2,
          highlights_count: 1,
        }),
      ]),
    );
    state.deleteJob.mockResolvedValueOnce(finishDelete("job_del", 3));

    render(<LibraryView />);
    expect(await screen.findByText("Synthetic stream 1")).toBeTruthy();

    const dialog = openDelete("Synthetic stream 1");
    const text = screen.getByRole("dialog").textContent ?? "";
    // Plain words: no index, no JSON.
    // Before any delete has said what the server removes, only what's true either way.
    expect(text).toContain(
      "Removes this analysis and its clips from the library.",
    );
    expect(text).not.toContain("older analysis");
    expect(text).toContain(
      "The finished clips and highlights are kept unless you tick the box.",
    );
    expect(text).toContain(
      "Downloaded chat and audio are kept, and the original video isn't touched, nor your video file my_stream.mp4.",
    );
    expect(text).not.toMatch(/index|JSON|MP4/);
    const checkbox = dialog.getByRole("checkbox", {
      name: "Also delete its 2 clips and 1 highlights video",
    });
    // Inline, not in a box of its own.
    expect(checkbox.closest("label")?.className).not.toContain("bg-surface");
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(checkbox);

    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });

    expect(state.deleteJob).toHaveBeenCalledWith("job_del", {
      deleteExports: true,
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("No analyses yet")).toBeTruthy();
    // The empty library leads on: to analyzing a VOD and to tracking a channel.
    expect(
      screen
        .getByRole("link", { name: "Track a channel" })
        .getAttribute("href"),
    ).toBe("/channels");
  });

  it("shows the older analysis a delete reveals on a server that deletes one job at a time", async () => {
    const newer = makeSummary({ job_id: "job_new", title: "Stream again" });
    const older = makeSummary({ job_id: "job_old", title: "Stream again" });
    state.listJobs
      .mockResolvedValueOnce(page([newer, ...history(1)]))
      .mockResolvedValue(page([older, ...history(1)]));
    // No `deleted_job_ids`: only the job asked for went.
    state.deleteJob.mockResolvedValueOnce({
      job_id: "job_new",
      deleted: true,
      deleted_files: 0,
    });

    render(<LibraryView />);
    await screen.findByText("Stream again");
    const dialog = openDelete("Stream again");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });

    // The list loads again and shows the VOD's older analysis, as the server does.
    await waitFor(() =>
      expect(link("Stream again").getAttribute("href")).toBe(
        "/jobs/job_old/results",
      ),
    );
  });

  it("surfaces delete errors in the dialog without removing the job", async () => {
    // Every load (the list loads again after a failed delete) has the job still.
    state.listJobs.mockResolvedValue(
      page([
        makeSummary({
          job_id: "job_err",
          export_count: 0,
          highlights_count: 0,
        }),
      ]),
    );
    state.deleteJob.mockRejectedValueOnce(
      new ApiRequestError(500, {
        code: "delete_failed",
        message: "Couldn't remove result file.",
        details: null,
      }),
    );

    render(<LibraryView />);
    expect(await screen.findByText("Synthetic stream 1")).toBeTruthy();

    const dialog = openDelete("Synthetic stream 1");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });

    expect(dialog.getByRole("alert").textContent).toBe(
      "Couldn't remove result file.",
    );
    expect(dialog.getByRole("button", { name: "Delete" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(
      screen.getByRole("link", { name: "Synthetic stream 1" }),
    ).toBeTruthy();
  });

  it("uses the standard words when a delete can't reach the server", async () => {
    state.listJobs.mockResolvedValueOnce(
      page([makeSummary({ job_id: "job_net", export_count: 0 })]),
    );
    state.deleteJob.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<LibraryView />);
    expect(await screen.findByText("Synthetic stream 1")).toBeTruthy();
    const dialog = openDelete("Synthetic stream 1");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });

    expect(dialog.getByRole("alert").textContent).toBe(
      "Couldn't delete this analysis. Can't reach the server. Check that AutoClipper is running, then try again.",
    );
  });

  it("lets a job with only queued renders be deleted, not one with a render in progress (#187)", async () => {
    state.listJobs.mockResolvedValue(
      page([
        makeSummary({
          job_id: "job_1",
          title: "Stream 1",
          exports: [renderJob("queued")],
        }),
        makeSummary({
          job_id: "job_2",
          title: "Stream 2",
          exports: [renderJob("running")],
        }),
        makeSummary({ job_id: "job_3", title: "Stream 3", state: "running" }),
      ]),
    );
    state.getJobStatuses.mockResolvedValue([]);

    await act(async () => {
      render(<LibraryView />);
    });

    let dialog = openDelete("Stream 1");
    expect(dialog.getByRole("button", { name: "Delete" })).toHaveProperty(
      "disabled",
      false,
    );
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));

    dialog = openDelete("Stream 2");
    expect(dialog.getByText(/is rendering/)).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Delete" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));

    // A running analysis can't be deleted or re-analyzed yet: no trash button, and a disabled
    // Re-analyze.
    expect(
      screen.queryByRole("button", { name: "Delete Stream 3" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Stream 3" }),
    );
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
    expect(
      screen
        .getByRole("menuitem", { name: "Re-analyze" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
  });

  it("unblocks Delete in an open dialog once the render in progress finishes", async () => {
    vi.useFakeTimers();
    const rendering = makeSummary({
      job_id: "job_r",
      title: "Stream R",
      exports: [renderJob("running")],
    });
    state.listJobs.mockResolvedValueOnce(page([rendering]));
    state.getJobStatuses.mockResolvedValueOnce([{ ...rendering, exports: [] }]);

    await act(async () => {
      render(<LibraryView />);
    });
    const dialog = openDelete("Stream R");
    const confirm = () => dialog.getByRole("button", { name: "Delete" });
    expect(confirm()).toHaveProperty("disabled", true);

    await tickPoll();
    expect(confirm()).toHaveProperty("disabled", false);
    expect(dialog.queryByText(/is rendering/)).toBeNull();
  });

  it("deletes several analyses at once in select mode", async () => {
    const running = makeSummary({
      job_id: "job_run",
      title: "Running stream",
      state: "running",
      result_available: false,
    });
    state.listJobs.mockResolvedValue(page([running, ...history(3)]));
    state.getJobStatuses.mockResolvedValue([running]);
    state.deleteJob.mockImplementation((jobId: string) =>
      Promise.resolve(finishDelete(jobId)),
    );

    render(<LibraryView />);
    await screen.findByText("Stream 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(
      screen
        .getByRole("button", { name: "Select" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    // In select mode a tile toggles its checkbox instead of opening; a running one has none.
    expect(within(jobs()).queryByRole("link", { name: "Stream 1" })).toBeNull();
    expect(
      screen.queryByRole("checkbox", { name: "Select Running stream" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 1" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 3" }));
    const bar = within(
      screen.getByRole("region", { name: "Selected analyses" }),
    );
    expect(bar.getByText("2 selected")).toBeTruthy();

    fireEvent.click(bar.getByRole("button", { name: "Delete 2" }));
    const dialog = within(
      screen.getByRole("dialog", { name: "Delete 2 analyses?" }),
    );
    expect(dialog.getByText("Stream 1 and Stream 3")).toBeTruthy();
    expect(dialog.getByRole("checkbox").getAttribute("type")).toBe("checkbox");
    expect(
      dialog.getByText("Also delete their 6 rendered videos"),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete 2" }));
    });

    expect(state.deleteJob.mock.calls).toEqual([
      ["job_1", { deleteExports: false }],
      ["job_3", { deleteExports: false }],
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(statuses()).toEqual(["Running", "Done"]);
    // Done: select mode ends.
    expect(
      screen.queryByRole("region", { name: "Selected analyses" }),
    ).toBeNull();
  });

  it("clears every analysis of the view, loading the pages not shown yet, and keeps running ones", async () => {
    const running = makeSummary({
      job_id: "job_run",
      title: "Running stream",
      state: "running",
      result_available: false,
    });
    const rest = history(25);
    state.listJobs
      // The first page, then the whole view for Select all and again for Clear all, then the
      // reload after it.
      .mockResolvedValueOnce(
        page([running, ...rest.slice(0, 19)], {
          total: 26,
          nextCursor: "c1",
        }),
      )
      .mockResolvedValueOnce(page([running, ...rest]))
      .mockResolvedValueOnce(page([running, ...rest]))
      .mockResolvedValue(page([running]));
    state.getJobStatuses.mockResolvedValue([running]);
    state.deleteJob.mockImplementation((jobId: string) =>
      Promise.resolve(finishDelete(jobId)),
    );

    render(<LibraryView />);
    await screen.findByText("Stream 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const bar = within(
      screen.getByRole("region", { name: "Selected analyses" }),
    );
    // Nothing selected deletes nothing (no "Clear all" a stray click could hit).
    expect(bar.getByRole("button", { name: "Delete" })).toHaveProperty(
      "disabled",
      true,
    );
    await act(async () => {
      fireEvent.click(bar.getByRole("button", { name: "Select all" }));
    });
    await act(async () => {
      fireEvent.click(bar.getByRole("button", { name: "Clear all" }));
    });
    expect(state.listJobs).toHaveBeenLastCalledWith({
      q: undefined,
      state: undefined,
      limit: 100,
      before: undefined,
    });
    const dialog = within(
      screen.getByRole("dialog", { name: "Clear all 25 analyses?" }),
    );
    expect(
      dialog.getByText(
        "1 analysis stays: it's still being analyzed or rendering.",
      ),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Clear all" }));
    });

    expect(state.deleteJob).toHaveBeenCalledTimes(25);
    expect(state.deleteJob).not.toHaveBeenCalledWith(
      "job_run",
      expect.anything(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(statuses()).toEqual(["Running"]));
  });

  it("keeps the analyses that couldn't be deleted in the dialog, with the reason", async () => {
    state.listJobs
      .mockResolvedValueOnce(page(history(3)))
      // The list loaded again after the failure: what the server still has.
      .mockResolvedValue(page([history(3)[1]]));
    state.deleteJob.mockImplementation((jobId: string) =>
      jobId === "job_2"
        ? Promise.reject(
            new ApiRequestError(409, {
              code: "job_in_progress",
              message: "A clip of it is rendering.",
              details: null,
            }),
          )
        : Promise.resolve(finishDelete(jobId)),
    );

    render(<LibraryView />);
    await screen.findByText("Stream 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await act(async () => {
      fireEvent.click(
        within(
          screen.getByRole("region", { name: "Selected analyses" }),
        ).getByRole("button", { name: "Select all" }),
      );
    });
    expect(screen.getByText("3 selected")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    });
    await act(async () => {
      fireEvent.click(
        within(
          screen.getByRole("dialog", { name: "Clear all 3 analyses?" }),
        ).getByRole("button", { name: "Clear all" }),
      );
    });

    // The two that went are gone; the one that didn't stays, named, with why.
    expect(tiles()).toHaveLength(1);
    expect(within(tiles()[0]).getByText("Stream 2")).toBeTruthy();
    // The deletes that went said the server removes whole rows: the words now say VODs.
    const dialog = within(
      screen.getByRole("dialog", { name: "Delete this VOD?" }),
    );
    const alert = dialog.getByRole("alert");
    expect(alert.textContent).toContain(
      "Deleted 2 of 3 VODs. 1 couldn't be deleted:",
    );
    expect(
      within(alert)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["A clip of it is rendering."]);
    expect(dialog.getByText("Stream 2")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Try again" })).toBeTruthy();
    // The list behind the dialog was loaded again, so it's what the server has.
    await waitFor(() => expect(tiles()).toHaveLength(1));
  });

  it("ends select mode after clearing a view of one VOD", async () => {
    state.listJobs.mockResolvedValue(page(history(1)));
    state.deleteJob.mockImplementation((jobId: string) =>
      Promise.resolve(finishDelete(jobId)),
    );
    render(<LibraryView />);
    await screen.findByText("Stream 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete 1" }));
    });
    await act(async () => {
      fireEvent.click(
        within(
          screen.getByRole("dialog", { name: "Delete this analysis?" }),
        ).getByRole("button", { name: "Delete" }),
      );
    });
    expect(state.deleteJob).toHaveBeenCalledWith("job_1", {
      deleteExports: false,
    });
    expect(
      screen.queryByRole("region", { name: "Selected analyses" }),
    ).toBeNull();
    expect(screen.getByText("No analyses yet")).toBeTruthy();
  });

  it("leaves select mode with Escape or ×", async () => {
    state.listJobs.mockResolvedValue(page(history(2)));
    render(<LibraryView />);
    await screen.findByText("Stream 1");

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 1" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("region", { name: "Selected analyses" }),
    ).toBeNull();
    expect(link("Stream 1").getAttribute("href")).toBe("/jobs/job_1/results");

    // Back in, the old selection is gone.
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.getByText("0 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done selecting" }));
    expect(
      screen.queryByRole("region", { name: "Selected analyses" }),
    ).toBeNull();
  });

  it("shows a job's details, with its warnings from the job itself", async () => {
    state.listJobs.mockResolvedValueOnce(
      page([
        makeSummary({
          job_id: "job_warn",
          video_id: "9000000003",
          title: "Synthetic stream 3",
          video_path: "D:\\vods\\friday.mp4",
          warning_count: 1,
          candidate_count: 7,
          export_count: 4,
          missing_export_count: 1,
        }),
      ]),
    );
    state.getJob.mockResolvedValueOnce({
      warnings: [
        {
          code: "chat_missing",
          message: "Chat replay isn't available for this VOD.",
        },
      ],
    } as Job);

    render(<LibraryView />);
    await screen.findByText("Synthetic stream 3");
    openMenu("Synthetic stream 3", "Details");

    const dialog = within(
      screen.getByRole("dialog", { name: "Synthetic stream 3" }),
    );
    const value = (label: string) =>
      dialog.getByText(label).nextElementSibling?.textContent;
    expect(value("VOD ID")).toContain("9000000003");
    expect(value("Moments")).toBe("7");
    expect(value("Exported clips")).toBe("4 (1 missing on disk)");
    expect(value("File")).toBe("friday.mp4");
    expect(value("Analyzed")).toBe("Nov 26, 2026 · 15:02 UTC");
    expect(
      await dialog.findByText("Chat replay isn't available for this VOD."),
    ).toBeTruthy();
    expect(state.getJob).toHaveBeenCalledWith("job_warn");
    expect(
      dialog.getByRole("link", { name: "Open results" }).getAttribute("href"),
    ).toBe("/jobs/job_warn/results");
  });

  it("re-analyzes a failed job from its tile and opens the new job's progress", async () => {
    const failed = makeSummary({
      job_id: "job_old",
      state: "failed",
      error: {
        code: "vod_unavailable",
        message: "This VOD isn't available on Twitch.",
        details: null,
      },
    });
    state.listJobs.mockResolvedValue(page([failed]));
    state.reanalyzeJob.mockResolvedValueOnce({
      job: { job_id: "job_new" },
      created: true,
    });

    render(<LibraryView />);
    await screen.findByText("Synthetic stream 1");
    // The failed job says why, and offers to run it again right on the tile.
    expect(
      screen.getByText("This VOD isn't available on Twitch.").className,
    ).toContain("text-status-failed");
    fireEvent.click(
      screen.getByRole("button", { name: "Re-analyze Synthetic stream 1" }),
    );
    const dialog = within(
      screen.getByRole("dialog", { name: "Analyze this video again?" }),
    );
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Re-analyze" }));
    });

    expect(state.reanalyzeJob).toHaveBeenCalledWith("job_old");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.push).toHaveBeenCalledWith("/jobs/job_new/results");
  });

  it("re-analyzes a finished job from its menu", async () => {
    state.listJobs.mockResolvedValue(page([makeSummary({ job_id: "job_d" })]));
    state.reanalyzeJob.mockResolvedValueOnce({
      job: { job_id: "job_next" },
      created: true,
    });

    render(<LibraryView />);
    await screen.findByText("Synthetic stream 1");
    // Only a failed job shows the button; a finished one keeps it in the menu.
    expect(
      screen.queryByRole("button", { name: "Re-analyze Synthetic stream 1" }),
    ).toBeNull();
    openMenu("Synthetic stream 1", "Re-analyze");
    const dialog = within(
      screen.getByRole("dialog", { name: "Analyze this video again?" }),
    );
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Re-analyze" }));
    });
    expect(state.push).toHaveBeenCalledWith("/jobs/job_next/results");
  });

  it("drops a ?highlight= whose job isn't in the loaded list", async () => {
    state.searchParams = new URLSearchParams("highlight=job_gone");
    window.history.replaceState(null, "", "/library?highlight=job_gone");
    state.listJobs.mockResolvedValueOnce(page(history(3)));

    render(<LibraryView />);
    expect(await screen.findByText("Stream 1")).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe(""));
  });

  it("gives a job without a thumbnail its channel's cover, tinted red when it failed", async () => {
    state.listJobs.mockResolvedValueOnce(
      page([
        makeSummary({
          job_id: "job_failed",
          state: "failed",
          thumbnail_url: null,
          result_available: false,
          error: { code: "vod_unavailable", message: "Gone.", details: null },
        }),
        makeSummary({
          job_id: "job_ok",
          title: "Synthetic stream 2",
          thumbnail_url: null,
        }),
      ]),
    );
    render(<LibraryView />);
    const title = await screen.findByRole("link", {
      name: "Synthetic stream 1",
    });
    const tile = title.closest("li") as HTMLLIElement;
    expect(within(tile).getByTestId("placeholder-cover")).toBeTruthy();
    expect(within(tile).getByTestId("failed-cover").className).toContain(
      "bg-status-failed",
    );
    expect(
      within(tile).getByText("Failed", { selector: "span:not([hidden])" }),
    ).toBeTruthy();
    // A finished job without a thumbnail gets the same channel cover, without the tint.
    const ok = link("Synthetic stream 2").closest("li") as HTMLLIElement;
    expect(within(ok).getByTestId("placeholder-cover")).toBeTruthy();
    expect(within(ok).queryByTestId("failed-cover")).toBeNull();
  });

  it("leaves the middle of a cover without a thumbnail to its status pill", async () => {
    state.listJobs.mockResolvedValueOnce(
      page([
        makeSummary({
          job_id: "job_failed",
          title: "No channel",
          state: "failed",
          thumbnail_url: null,
          broadcaster_id: null,
          broadcaster_login: null,
          broadcaster_display_name: null,
          result_available: false,
          error: { code: "vod_unavailable", message: "Gone.", details: null },
        }),
        makeSummary({
          job_id: "job_run",
          video_id: "9000000002",
          title: "Running one",
          state: "running",
          thumbnail_url: null,
          result_available: false,
          finished_at: null,
        }),
        makeSummary({
          job_id: "job_ok",
          video_id: "9000000003",
          title: "Done one",
          thumbnail_url: null,
        }),
      ]),
    );
    render(<LibraryView />);
    const cover = async (name: string) =>
      within(
        (await screen.findByRole("link", { name })).closest(
          "li",
        ) as HTMLLIElement,
      ).getByTestId("placeholder-cover");
    // Under a pill the cover is only its tint: no file icon or avatar peeks out around it.
    const failed = await cover("No channel");
    expect(failed.querySelector("svg")).toBeNull();
    expect(failed.textContent).toBe("");
    expect((await cover("Running one")).textContent).toBe("");
    // A finished tile has nothing in the middle, so it keeps the channel's avatar.
    expect((await cover("Done one")).textContent).toContain("U0");
  });

  it("falls back to the channel cover when a thumbnail doesn't load", async () => {
    state.listJobs.mockResolvedValueOnce(
      page([makeSummary({ thumbnail_url: "https://example.test/gone.jpg" })]),
    );
    render(<LibraryView />);
    const tile = (
      await screen.findByRole("link", { name: "Synthetic stream 1" })
    ).closest("li") as HTMLLIElement;
    const image = tile.querySelector("img") as HTMLImageElement;
    expect(image.getAttribute("src")).toBe("https://example.test/gone.jpg");
    fireEvent.error(image);
    expect(tile.querySelector("img")).toBeNull();
    expect(within(tile).getByTestId("placeholder-cover")).toBeTruthy();
  });

  it("tabs through the toolbar in the order it's drawn", async () => {
    state.listJobs.mockResolvedValueOnce(page(history(2)));
    render(<LibraryView />);
    await screen.findByText("Stream 1");
    const toolbar = screen.getByRole("region", { name: "Library filters" });
    const stops = [
      within(toolbar).getByRole("searchbox"),
      within(toolbar).getByRole("radiogroup", { name: "Filter by status" }),
      within(toolbar).getByRole("radiogroup", { name: "View" }),
      within(toolbar).getByRole("button", { name: "Select" }),
      within(toolbar).getByRole("button", { name: "Refresh" }),
    ];
    for (let i = 1; i < stops.length; i += 1) {
      expect(
        stops[i - 1].compareDocumentPosition(stops[i]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    // The view labels are always in the page; CSS hides them below 1280 px, so nothing
    // changes once the page hydrates.
    const gallery = viewOption("Gallery");
    expect(gallery.textContent).toBe("Gallery");
    expect(gallery.querySelector("span")?.className).toContain(
      "max-xl:sr-only",
    );
    expect(gallery.getAttribute("aria-label")).toBeNull();
  });

  it("scrolls to and outlines ?highlight=, briefly", async () => {
    vi.useFakeTimers();
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    window.localStorage.setItem(LIBRARY_LAYOUT_KEY, "channels");
    state.searchParams = new URLSearchParams("state=done&highlight=job_2");
    window.history.replaceState(
      null,
      "",
      "/library?state=done&highlight=job_2",
    );
    state.listJobs.mockResolvedValueOnce(page(history(3)));

    await act(async () => {
      render(<LibraryView />);
    });

    // A highlight shows jobs even when channel cards were the last view.
    expect(viewOption("Gallery").getAttribute("aria-checked")).toBe("true");
    const tile = document.getElementById("library-job-job_2");
    expect(scrolled.mock.contexts).toEqual([tile]);
    expect(tile?.firstElementChild?.className).toContain("outline-accent");
    expect(window.location.search).toBe("?state=done&highlight=job_2");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(tile?.firstElementChild?.className).not.toContain("outline-accent");
    // Once the outline ends, it leaves the URL (the filter stays), so a reload doesn't outline
    // the job again.
    expect(window.location.search).toBe("?state=done");
  });

  it("groups by channel from the server's channel list, then narrows the gallery to one", async () => {
    const otherChannel = makeSummary({
      job_id: "k1",
      title: "user_003 k1",
      broadcaster_id: "2",
      broadcaster_display_name: "user_003",
      broadcaster_login: "user_003",
    });
    serveLibrary([
      channelJob("j1"),
      otherChannel,
      channelJob("j2", { state: "failed" }),
      makeSummary({
        job_id: "u1",
        title: "Local file",
        broadcaster_id: null,
        broadcaster_display_name: null,
        broadcaster_login: null,
      }),
    ]);

    render(<LibraryView />);
    await screen.findByText("user_002 j1");
    expect(window.localStorage.getItem(LIBRARY_LAYOUT_KEY)).toBeNull();
    // In the gallery each tile names its channel, as a link to the channel's page.
    const tile = link("user_002 j1").closest("li") as HTMLLIElement;
    expect(
      within(tile).getByRole("link", { name: "user_002" }).getAttribute("href"),
    ).toBe("/channels?channel=user_002");

    await act(async () => {
      fireEvent.click(viewOption("By channel"));
    });
    expect(window.localStorage.getItem(LIBRARY_LAYOUT_KEY)).toBe("channels");
    // One request for the channels and their newest analyses, not every analysis.
    expect(state.listJobChannels).toHaveBeenCalledExactlyOnceWith({
      q: undefined,
      state: undefined,
      jobs_per_channel: 20,
    });
    const sections = within(screen.getByRole("list", { name: "Channels" }));
    // Newest first, analyses without a channel last.
    const headings = sections.getAllByRole("heading", { level: 2 });
    expect(headings).toEqual([
      sections.getByRole("heading", { name: "user_002" }),
      sections.getByRole("heading", { name: "user_003" }),
      sections.getByRole("heading", { name: "Unknown channel" }),
    ]);
    expect(screen.getByText("3 channels · 4 analyses")).toBeTruthy();
    expect(chip(/failed/i).textContent).toBe("Failed1");
    // A channel's name leads to its page; an unknown channel has none, and a neutral icon
    // instead of "UC" initials.
    expect(within(headings[0]).getByRole("link").getAttribute("href")).toBe(
      "/channels?channel=user_002",
    );
    expect(within(headings[2]).queryByRole("link")).toBeNull();
    expect(within(headings[2]).queryByText("UC")).toBeNull();
    expect(headings[2].querySelector("svg")).toBeTruthy();
    // Each section lists its analyses; every one opens its job page, and says the channel
    // only once, in the heading.
    const user_002 = within(screen.getByRole("list", { name: "user_002" }));
    expect(user_002.getAllByRole("listitem")).toHaveLength(2);
    expect(
      user_002.getByRole("link", { name: "user_002 j1" }).getAttribute("href"),
    ).toBe("/jobs/j1/results");
    expect(user_002.queryByRole("link", { name: "user_002" })).toBeNull();

    // The status filter narrows the channels too.
    await act(async () => {
      fireEvent.click(chip(/failed/i));
    });
    expect(state.listJobChannels).toHaveBeenLastCalledWith({
      q: undefined,
      state: "failed",
      jobs_per_channel: 20,
    });
    expect(screen.getByText("1 channel · 1 analysis")).toBeTruthy();
    await act(async () => {
      fireEvent.click(chip(/^all/i));
    });

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Show all 2 VODs of user_002" }),
      );
    });
    expect(viewOption("Gallery").getAttribute("aria-checked")).toBe("true");
    // The login, which reads and shares better than the broadcaster ID.
    expect(window.location.search).toBe("?channel=user_002");
    // The server narrows the list to the channel.
    expect(state.listJobs).toHaveBeenLastCalledWith({
      q: undefined,
      state: undefined,
      channel: "user_002",
      limit: 20,
      before: undefined,
    });
    expect(tiles()).toHaveLength(2);
    expect(screen.queryByText("user_003 k1")).toBeNull();
    expect(chip(/^all/i).textContent).toBe("All2");
    // The channel's tag names it, so the tiles don't repeat it.
    expect(within(jobs()).queryByRole("link", { name: "user_002" })).toBeNull();

    // The status filter applies within the channel.
    await act(async () => {
      fireEvent.click(chip(/failed/i));
    });
    expect(tiles()).toHaveLength(1);
    expect(window.location.search).toBe("?state=failed&channel=user_002");
    expect(state.listJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "failed", channel: "user_002" }),
    );

    // Without a channel, the gallery pages over the whole library again.
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Remove filter: user_002" }),
      );
    });
    expect(window.location.search).toBe("?state=failed");
    expect(state.listJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: "failed",
        channel: undefined,
        limit: 20,
      }),
    );
    await act(async () => {
      fireEvent.click(chip(/^all/i));
    });
    expect(tiles()).toHaveLength(4);
  });

  it("names a channel picked in By channel even when nothing of it matches", async () => {
    serveLibrary([
      channelJob("j1", { broadcaster_display_name: "User Two" }),
      channelJob("j2", {
        state: "failed",
        broadcaster_display_name: "User Two",
      }),
    ]);
    window.localStorage.setItem(LIBRARY_LAYOUT_KEY, "channels");

    render(<LibraryView />);
    await screen.findByRole("heading", { name: "User Two" });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Show all 2 VODs of User Two" }),
      );
    });
    await act(async () => {
      fireEvent.click(chip(/running/i));
    });
    expect(await screen.findByText("No matching analyses")).toBeTruthy();
    // The tag names the channel, not its login, though no running job of it is shown.
    expect(
      screen.getByRole("button", { name: "Remove filter: User Two" }),
    ).toBeTruthy();
    expect(chip(/^all/i).textContent).toBe("All2");
    expect(chip(/running/i).textContent).toBe("Running0");
  });

  it("follows running analyses in By channel and lists the channels again after a delete", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem(LIBRARY_LAYOUT_KEY, "channels");
    const running = channelJob("j1", {
      state: "running",
      progress: {
        stage: "fetching_clips",
        stage_index: 2,
        stage_count: 6,
        stage_fraction: null,
        message: "Fetching viewer clips",
      },
      candidate_count: null,
      result_available: false,
    });
    const library = [
      running,
      channelJob("j2"),
      makeSummary({
        job_id: "k1",
        title: "user_003 k1",
        broadcaster_id: "2",
        broadcaster_display_name: "user_003",
        broadcaster_login: "user_003",
      }),
    ];
    serveLibrary(library);
    const finished = { ...running, state: "done" as const, progress: null };
    state.getJobStatuses.mockResolvedValueOnce([finished]);

    await act(async () => {
      render(<LibraryView />);
    });
    expect(state.listJobs).not.toHaveBeenCalled();
    expect(statusOf(link("user_002 j1"))).toBe("Running, 17%");

    // The running analysis in a channel's row is polled like any other.
    library[0] = finished;
    await tickPoll();
    expect(state.getJobStatuses).toHaveBeenCalledExactlyOnceWith(["j1"]);
    expect(statusOf(link("user_002 j1"))).toBe("Done");
    expect(state.listJobChannels).toHaveBeenCalledTimes(1);

    // Deleting the other channel's only analysis takes its section away, and the channels are
    // listed again to fill the rows.
    state.deleteJob.mockImplementation((jobId: string) => {
      library.splice(
        library.findIndex((job) => job.job_id === jobId),
        1,
      );
      return Promise.resolve(finishDelete(jobId));
    });
    const dialog = openDelete("user_003 k1");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });
    expect(screen.queryByRole("heading", { name: "user_003" })).toBeNull();
    expect(state.listJobChannels).toHaveBeenCalledTimes(2);
    expect(screen.getByText("1 channel · 2 analyses")).toBeTruthy();
  });

  it("filters and searches a channel on the server", async () => {
    vi.useFakeTimers();
    state.searchParams = new URLSearchParams("channel=user_002");
    serveLibrary([
      channelJob("j1", { title: "Ranked grind" }),
      channelJob("j2", { title: "Ranked again", state: "failed" }),
      channelJob("j3", { title: "Just chatting" }),
      makeSummary({ job_id: "k1", title: "Ranked with a friend" }),
    ]);

    await act(async () => {
      render(<LibraryView />);
    });
    expect(state.listJobs).toHaveBeenCalledExactlyOnceWith({
      q: undefined,
      state: undefined,
      channel: "user_002",
      limit: 20,
      before: undefined,
    });
    expect(tiles()).toHaveLength(3);
    // The chips count within the channel.
    expect(state.loadStatusCounts).toHaveBeenLastCalledWith("", "user_002");
    expect(chip(/done/i).textContent).toBe("Done2");

    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "ranked" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(state.listJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ q: "ranked", channel: "user_002" }),
    );
    expect(tiles()).toHaveLength(2);
    expect(screen.queryByText("Ranked with a friend")).toBeNull();
    expect(chip(/^all/i).textContent).toBe("All2");
    expect(chip(/done/i).textContent).toBe("Done1");

    await act(async () => {
      fireEvent.click(chip(/failed/i));
    });
    expect(tiles()).toHaveLength(1);
    expect(screen.getByText("Ranked again")).toBeTruthy();
  });

  it("pages a channel 20 at a time from the server", async () => {
    state.searchParams = new URLSearchParams("channel=user_002");
    serveLibrary([
      ...Array.from({ length: 45 }, (_, index) => channelJob(`j${index + 1}`)),
      makeSummary({ job_id: "k1", title: "Another channel" }),
    ]);

    render(<LibraryView />);
    await screen.findByText("user_002 j1");
    expect(tiles()).toHaveLength(20);
    expect(screen.getByText("Showing 20 of 45")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    expect(state.listJobs).toHaveBeenLastCalledWith({
      q: undefined,
      state: undefined,
      channel: "user_002",
      limit: 20,
      before: "20",
    });
    expect(tiles()).toHaveLength(40);
    expect(screen.getByText("Showing 40 of 45")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    expect(tiles()).toHaveLength(45);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(screen.queryByText("Another channel")).toBeNull();
    // Three pages of 20, each its own request.
    expect(state.listJobs).toHaveBeenCalledTimes(3);
  });

  it("moves focus to the next tile after a delete, else the previous one", async () => {
    state.listJobs.mockResolvedValueOnce(page(history(3)));
    state.deleteJob.mockImplementation((jobId: string) =>
      Promise.resolve(finishDelete(jobId)),
    );

    render(<LibraryView />);
    await screen.findByText("Stream 2");

    let dialog = openDelete("Stream 2");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });
    expect(screen.queryByText("Stream 2")).toBeNull();
    expect(document.activeElement).toBe(link("Stream 3"));

    // The last tile has no next one: focus goes back to the one before it.
    dialog = openDelete("Stream 3");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });
    expect(document.activeElement).toBe(link("Stream 1"));
  });

  it("moves focus to the search field when the delete leaves no tile on screen", async () => {
    state.searchParams = new URLSearchParams("state=failed");
    state.listJobs.mockResolvedValueOnce(
      page([makeSummary({ job_id: "job_f", state: "failed" })]),
    );
    state.deleteJob.mockResolvedValueOnce(finishDelete("job_f"));

    render(<LibraryView />);
    await screen.findByText("Synthetic stream 1");
    const dialog = openDelete("Synthetic stream 1");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });
    expect(screen.getByText("No matching analyses")).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole("searchbox", { name: "Search analyses" }),
    );
  });

  it("shows compact rows in the All view and remembers the choice", async () => {
    state.listJobs.mockResolvedValue(
      page([
        makeSummary({
          job_id: "job_q",
          title: "Waiting stream",
          state: "queued",
          queue_position: 3,
        }),
        makeSummary({ job_id: "job_d", export_count: 10 }),
      ]),
    );
    state.getJobStatuses.mockResolvedValue([]);

    const { unmount } = render(<LibraryView />);
    await screen.findByText("Waiting stream");
    fireEvent.click(viewOption("All"));

    const rows = tiles();
    expect(within(rows[0]).getAllByText("Queued · 3rd").length).toBeGreaterThan(
      0,
    );
    expect(
      statusOf(within(rows[0]).getByRole("link", { name: "Waiting stream" })),
    ).toBe("Queued, 3rd in line");
    // A queued job can't be deleted yet: no trash button on its row.
    expect(
      within(rows[0]).queryByRole("button", { name: /^Delete/ }),
    ).toBeNull();
    // The channel is a link to its page.
    expect(
      within(rows[1])
        .getByRole("link", { name: "user_001" })
        .getAttribute("href"),
    ).toBe("/channels?channel=user_001");
    expect(within(rows[1]).getByText("10 clips")).toBeTruthy();
    // The analysis's own date, in local time and named as such (the results show the stream's):
    // when it finished, by this machine's calendar.
    expect(within(rows[1]).getByTitle("Analyzed").textContent).toBe(
      `Analyzed ${formatLocalDate("2026-11-26T15:02:00Z")}`,
    );
    // A queued job hasn't been analyzed yet: when it was submitted.
    expect(within(rows[0]).getByTitle("Submitted")).toBeTruthy();
    expect(
      within(rows[1])
        .getByRole("link", { name: "Synthetic stream 1" })
        .getAttribute("href"),
    ).toBe("/jobs/job_d/results");

    unmount();
    render(<LibraryView />);
    await screen.findByText("Waiting stream");
    expect(viewOption("All").getAttribute("aria-checked")).toBe("true");
  });

  it("refreshes when the app creates, re-analyzes or deletes a job elsewhere", async () => {
    state.listJobs
      .mockResolvedValueOnce(page(history(1)))
      .mockResolvedValueOnce(page(history(2)));

    render(<LibraryView />);
    await screen.findByText("Stream 1");
    const countsBefore = state.loadStatusCounts.mock.calls.length;

    await act(async () => {
      window.dispatchEvent(new Event(JOBS_CHANGED_EVENT));
    });
    expect(await screen.findByText("Stream 2")).toBeTruthy();
    expect(state.listJobs).toHaveBeenCalledTimes(2);
    expect(state.loadStatusCounts.mock.calls.length).toBe(countsBefore + 1);
  });

  it.each(["poll first", "page first"])(
    "keeps all 40 rows when Load more overlaps a poll (%s)",
    async (order) => {
      vi.useFakeTimers();
      const [finished, ...older] = history(40);
      const running = { ...finished, state: "running" as const };
      const total = 40;
      const nextPage = Promise.withResolvers<JobListResponse>();
      const poll = Promise.withResolvers<JobSummary[]>();
      state.listJobs
        .mockResolvedValueOnce(
          page([running, ...older.slice(0, 19)], {
            total,
            nextCursor: "after-20",
          }),
        )
        .mockReturnValueOnce(nextPage.promise);
      state.getJobStatuses.mockReturnValueOnce(poll.promise);
      state.getJobStatuses.mockResolvedValueOnce([finished]);

      await act(async () => {
        render(<LibraryView />);
      });
      await tickPoll();
      expect(state.getJobStatuses).toHaveBeenCalledExactlyOnceWith([
        running.job_id,
      ]);
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
      expect(state.listJobs).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: 20, before: "after-20" }),
      );

      if (order === "poll first") {
        await act(async () => poll.resolve([finished]));
        await act(async () =>
          nextPage.resolve(page(older.slice(19), { total })),
        );
      } else {
        await act(async () =>
          nextPage.resolve(page(older.slice(19), { total })),
        );
        await act(async () => poll.resolve([finished]));
        expect(statusOf(link("Stream 1"))).toBe("Running");
        await tickPoll();
        expect(state.getJobStatuses).toHaveBeenCalledTimes(2);
      }

      expect(tiles()).toHaveLength(40);
      expect(statuses()).toEqual(Array(40).fill("Done"));
      expect(state.listJobs).toHaveBeenCalledTimes(2);
    },
  );

  it("reconciles a cross-tab deletion when loading the rest of the history", async () => {
    const original = history(25);
    state.listJobs
      .mockResolvedValueOnce(
        page(original.slice(0, 20), { total: 25, nextCursor: "after-20" }),
      )
      .mockResolvedValueOnce(page(original.slice(20), { total: 24 }))
      .mockResolvedValueOnce(page(original.slice(1), { total: 24, limit: 40 }));

    render(<LibraryView />);
    expect(await screen.findByText("Stream 1")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });

    expect(state.listJobs).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ before: "after-20", limit: 20 }),
    );
    expect(state.listJobs).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ before: undefined, limit: 40 }),
    );
    expect(screen.queryByText("Stream 1")).toBeNull();
    expect(screen.getByText("Stream 21")).toBeTruthy();
    expect(tiles()).toHaveLength(24);
  });

  it("does not restore a deleted row from an older poll's history refresh", async () => {
    vi.useFakeTimers();
    const [removed, finished, missing] = history(3);
    const running = { ...finished, state: "running" as const };
    const queued = { ...missing, state: "queued" as const };
    const oldHistory = Promise.withResolvers<JobListResponse>();
    state.listJobs
      .mockResolvedValueOnce(page([removed, running, queued]))
      .mockReturnValueOnce(oldHistory.promise)
      .mockResolvedValueOnce(page([finished]));
    state.getJobStatuses
      .mockResolvedValueOnce([running])
      .mockResolvedValueOnce([finished]);
    state.deleteJob.mockResolvedValueOnce(finishDelete(removed.job_id));

    await act(async () => {
      render(<LibraryView />);
    });
    await tickPoll();
    expect(state.listJobs).toHaveBeenCalledTimes(2);
    const confirmation = openDelete("Stream 1");
    await act(async () => {
      fireEvent.click(confirmation.getByRole("button", { name: "Delete" }));
    });
    expect(screen.queryByText("Stream 1")).toBeNull();

    await act(async () => oldHistory.resolve(page([removed, finished])));
    expect(screen.queryByText("Stream 1")).toBeNull();
    await tickPoll();

    expect(state.getJobStatuses).toHaveBeenNthCalledWith(2, [
      running.job_id,
      queued.job_id,
    ]);
    expect(tiles()).toHaveLength(1);
    expect(statusOf(link("Stream 2"))).toBe("Done");
    await tickPoll();
    expect(state.getJobStatuses).toHaveBeenCalledTimes(2);
  });

  it("restarts polling the Running filter after a pending deletion triggers a refresh", async () => {
    vi.useFakeTimers();
    const [removed, finished] = history(2);
    const running = { ...finished, state: "running" as const };
    const deletion = Promise.withResolvers<DeleteJobResponse>();
    const stalePoll = Promise.withResolvers<JobSummary[]>();
    const refresh = Promise.withResolvers<JobListResponse>();
    state.listJobs
      .mockResolvedValueOnce(page([removed, running]))
      .mockResolvedValueOnce(page([running]))
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(page([]));
    state.deleteJob.mockReturnValueOnce(deletion.promise);
    state.getJobStatuses
      .mockReturnValueOnce(stalePoll.promise)
      .mockResolvedValueOnce([finished]);

    await act(async () => {
      render(<LibraryView />);
    });
    const confirmation = openDelete("Stream 1");
    fireEvent.click(confirmation.getByRole("button", { name: "Delete" }));
    // The filter changes while the delete is still running (the sidebar link, another tab).
    await act(async () => {
      fireEvent.click(chip(/running/i));
    });
    await tickPoll();
    expect(state.getJobStatuses).toHaveBeenCalledExactlyOnceWith([
      running.job_id,
    ]);

    await act(async () => deletion.resolve(finishDelete(removed.job_id)));
    expect(state.listJobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "running" }),
    );
    await act(async () => stalePoll.resolve([finished]));
    expect(statusOf(link("Stream 2"))).toBe("Running");
    await act(async () => refresh.resolve(page([running])));
    await tickPoll();

    expect(state.getJobStatuses).toHaveBeenNthCalledWith(2, [running.job_id]);
    expect(screen.getByText("No matching analyses")).toBeTruthy();
    await tickPoll();
    expect(state.getJobStatuses).toHaveBeenCalledTimes(2);
  });

  it("polls one batch for active rows beyond 100 loaded jobs", async () => {
    vi.useFakeTimers();
    const all = history(102);
    const renderActive = {
      ...all[100],
      exports: [renderJob("running")],
    } satisfies JobSummary;
    const analysisActive = { ...all[101], state: "running" as const };
    for (let offset = 0; offset < 100; offset += 20) {
      state.listJobs.mockResolvedValueOnce(
        page(all.slice(offset, offset + 20), {
          total: 102,
          nextCursor: `after-${offset + 20}`,
        }),
      );
    }
    state.listJobs.mockResolvedValueOnce(
      page([renderActive, analysisActive], { total: 102 }),
    );
    state.getJobStatuses.mockResolvedValueOnce([all[100], all[101]]);

    await act(async () => {
      render(<LibraryView />);
    });
    for (let offset = 20; offset <= 100; offset += 20) {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Load more" }));
      });
      expect(state.listJobs).toHaveBeenLastCalledWith(
        expect.objectContaining({ before: `after-${offset}`, limit: 20 }),
      );
    }
    expect(statusOf(link("Stream 102"))).toBe("Running");
    await tickPoll();

    expect(state.getJobStatuses).toHaveBeenCalledExactlyOnceWith([
      "job_101",
      "job_102",
    ]);
    expect(state.listJobs).toHaveBeenCalledTimes(6);
    expect(tiles()).toHaveLength(102);
    expect(statusOf(link("Stream 102"))).toBe("Done");
    const dialog = openDelete("Stream 101");
    expect(dialog.getByRole("button", { name: "Delete" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("redraws only the jobs a poll or a refresh changed", async () => {
    vi.useFakeTimers();
    let draws = 0;
    // A copy as the server would send it, counting how often its tile reads the title.
    const idle = () =>
      Object.defineProperty(
        makeSummary({ job_id: "job_idle", video_id: "9000000001" }),
        "title",
        {
          enumerable: true,
          get() {
            // JSON.stringify reads it too, when a refresh compares the jobs.
            if (!new Error().stack?.includes("JSON.stringify")) draws += 1;
            return "Idle stream";
          },
        },
      );
    const running = (percent: number) =>
      makeSummary({
        job_id: "job_running",
        video_id: "9000000002",
        title: "Live stream",
        state: "running",
        progress: {
          stage: "scoring",
          stage_index: 5,
          stage_count: 7,
          stage_fraction: null,
          overall_fraction: percent / 100,
          eta_s: null,
          message: "Scoring moments",
        },
      });
    state.listJobs.mockImplementation(() =>
      Promise.resolve(page([idle(), running(40)])),
    );
    state.getJobStatuses.mockResolvedValue([running(55)]);
    await act(async () => {
      render(<LibraryView />);
    });
    const drawn = draws;
    expect(drawn).toBeGreaterThan(0);

    await tickPoll();
    expect(statusOf(link("Live stream"))).toContain("55%");
    expect(draws).toBe(drawn);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });
    expect(statusOf(link("Live stream"))).toContain("40%");
    expect(draws).toBe(drawn);
  });
});

describe("LibraryView after review", () => {
  beforeEach(() => {
    state.searchParams = new URLSearchParams();
    state.loadStatusCounts.mockResolvedValue(NO_COUNTS);
    window.localStorage.clear();
    window.history.replaceState(null, "", "/library");
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.resetAllMocks();
  });

  function withToasts(children: ReactNode) {
    return <ToastProvider>{children}</ToastProvider>;
  }

  function bar() {
    return within(screen.getByRole("region", { name: "Selected analyses" }));
  }

  it("waits for the list of a new filter or search before Select all, Delete or Clear all", async () => {
    const done = makeSummary({ job_id: "job_done", title: "Done stream" });
    const failed = makeSummary({
      job_id: "job_failed",
      title: "Failed stream",
      state: "failed",
      error: { code: "vod_unavailable", message: "Gone.", details: null },
    });
    let answerFailed: ((value: JobListResponse) => void) | undefined;
    state.listJobs
      .mockResolvedValueOnce(page([done, failed]))
      .mockImplementationOnce(
        () =>
          new Promise<JobListResponse>((resolve) => {
            answerFailed = resolve;
          }),
      )
      .mockResolvedValue(page([failed]));

    render(<LibraryView />);
    await screen.findByText("Done stream");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await act(async () => {
      fireEvent.click(chip(/failed/i));
    });

    // The Failed list hasn't come yet: nothing may act on the list still on screen.
    expect(bar().getByRole("button", { name: "Select all" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(bar().getByRole("button", { name: "Loading…" })).toHaveProperty(
      "disabled",
      true,
    );
    await act(async () => {
      answerFailed?.(page([failed]));
    });

    await act(async () => {
      fireEvent.click(bar().getByRole("button", { name: "Select all" }));
    });
    await act(async () => {
      fireEvent.click(bar().getByRole("button", { name: "Delete 1" }));
    });
    const dialog = within(
      screen.getByRole("dialog", { name: "Delete this analysis?" }),
    );
    expect(dialog.getByText("Failed stream")).toBeTruthy();
    expect(dialog.queryByText("Done stream")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));

    // A search still being typed is not the view yet either.
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "nothing like it" },
    });
    expect(bar().getByRole("button", { name: "Loading…" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("counts a VOD deleted elsewhere as deleted and loads the list again", async () => {
    state.listJobs
      .mockResolvedValueOnce(page(history(2)))
      .mockResolvedValue(page([history(2)[1]]));
    state.deleteJob.mockRejectedValueOnce(
      new ApiRequestError(404, {
        code: "job_not_found",
        message: "This analysis no longer exists.",
        details: null,
      }),
    );

    render(withToasts(<LibraryView />));
    await screen.findByText("Stream 1");
    const dialog = openDelete("Stream 1");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });

    // No dialog stuck on a job that isn't there; the tile goes, and the list is reloaded.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Stream 1")).toBeNull();
    expect(state.listJobs.mock.calls.length).toBeGreaterThan(1);
    await waitFor(() => expect(statuses()).toEqual(["Done"]));
  });

  it("words deletes for a server that removes only the analysis shown, and says when an older one is shown", async () => {
    // Two analyses of one VOD (the newer one is its row), and another VOD.
    const newer = makeSummary({
      job_id: "job_new",
      video_id: "9000000077",
      title: "Stream again",
    });
    const older = { ...newer, job_id: "job_old" };
    state.listJobs
      .mockResolvedValueOnce(page([newer, ...history(1)]))
      .mockResolvedValue(page([older, ...history(1)]));
    // No `deleted_job_ids`: only the job asked for went.
    state.deleteJob.mockResolvedValue({
      job_id: "job_new",
      deleted: true,
      deleted_files: 0,
    });

    render(withToasts(<LibraryView />));
    await screen.findByText("Stream again");
    let dialog = openDelete("Stream again");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });

    expect(
      await screen.findByText(
        "An older analysis of “Stream again” is now shown.",
      ),
    ).toBeTruthy();
    // The server has said what it deletes: the next confirmation says it plainly.
    dialog = openDelete("Stream 1");
    expect(screen.getByRole("dialog").textContent).toContain(
      "If the VOD has an older analysis, that one stays and takes its place.",
    );
  });

  it("words deletes for a server that removes a VOD's whole row once one has said so", async () => {
    state.listJobs.mockResolvedValue(page(history(2)));
    state.deleteJob.mockImplementation((jobId: string) =>
      Promise.resolve(finishDelete(jobId)),
    );

    render(withToasts(<LibraryView />));
    await screen.findByText("Stream 1");
    let dialog = openDelete("Stream 1");
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    });
    expect(screen.getByText("Deleted “Stream 1”.")).toBeTruthy();

    dialog = openDelete("Stream 2");
    expect(
      screen.getByRole("dialog", { name: "Delete this VOD?" }).textContent,
    ).toContain("Removes this VOD's analyses and clips from the library.");
    expect(dialog.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("offers nothing to delete when everything in view is still running", async () => {
    const running = makeSummary({
      job_id: "job_run",
      title: "Running stream",
      state: "running",
      result_available: false,
    });
    state.listJobs.mockResolvedValue(page([running]));
    state.getJobStatuses.mockResolvedValue([running]);

    render(withToasts(<LibraryView />));
    await screen.findByText("Running stream");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await act(async () => {
      fireEvent.click(bar().getByRole("button", { name: "Select all" }));
    });
    expect(screen.getByText("0 selected")).toBeTruthy();
    expect(bar().getByRole("button", { name: "Delete" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says which selected analyses stay when they started rendering since", async () => {
    vi.useFakeTimers();
    const queuedRender = makeSummary({
      job_id: "job_1",
      title: "Stream 1",
      exports: [renderJob("queued")],
    });
    const rendering = { ...queuedRender, exports: [renderJob("running")] };
    state.listJobs.mockResolvedValue(
      page([
        queuedRender,
        makeSummary({ job_id: "job_2", title: "Stream 2" }),
        // Not selected, so the selection isn't the whole view.
        makeSummary({ job_id: "job_3", title: "Stream 3" }),
      ]),
    );
    state.getJobStatuses.mockResolvedValue([rendering]);

    await act(async () => {
      render(<LibraryView />);
    });
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 1" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 2" }));
    // A poll: Stream 1's clip has started rendering, so it can't be deleted now.
    await tickPoll();
    fireEvent.click(bar().getByRole("button", { name: "Delete 2" }));

    const dialog = within(
      screen.getByRole("dialog", { name: "Delete this analysis?" }),
    );
    expect(dialog.getByText("Stream 2")).toBeTruthy();
    expect(
      dialog.getByText(
        "1 analysis stays: it's still being analyzed or rendering.",
      ),
    ).toBeTruthy();
  });

  it("in select mode, shows a tile's channel as text, not a link it would leave the page by", async () => {
    state.listJobs.mockResolvedValue(page(history(1)));
    render(<LibraryView />);
    await screen.findByText("Stream 1");
    const tile = link("Stream 1").closest("li") as HTMLLIElement;
    expect(within(tile).getByRole("link", { name: "user_001" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(within(tile).queryByRole("link", { name: "user_001" })).toBeNull();
    expect(within(tile).getByText("user_001")).toBeTruthy();
  });

  it("puts a tile's own link before its controls in the tab order", async () => {
    state.listJobs.mockResolvedValue(page(history(1)));
    render(<LibraryView />);
    await screen.findByText("Stream 1");
    const title = link("Stream 1");
    const tile = title.closest("li") as HTMLLIElement;
    for (const control of [
      within(tile).getByRole("button", { name: "Delete Stream 1" }),
      within(tile).getByRole("button", { name: "More actions for Stream 1" }),
    ]) {
      expect(
        title.compareDocumentPosition(control) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("keeps the selection bar above a phone's home indicator", async () => {
    state.listJobs.mockResolvedValue(page(history(1)));
    render(<LibraryView />);
    await screen.findByText("Stream 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const region = screen.getByRole("region", { name: "Selected analyses" });
    expect(region.parentElement?.className).toContain("safe-area-inset-bottom");
  });

  it("loads the list again when the page shows again, and leaves select mode when it's hidden", async () => {
    state.listJobs.mockResolvedValueOnce(page([]));
    const view = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <LibraryView />
      </Activity>
    );
    const { rerender } = render(view("visible"));
    expect(await screen.findByText("No analyses yet")).toBeTruthy();

    // Away from the library, a VOD is analyzed (its events go unheard while it's hidden).
    await act(async () => {
      rerender(view("hidden"));
    });
    state.listJobs.mockResolvedValue(page(history(2)));
    await act(async () => {
      rerender(view("visible"));
    });
    expect(await screen.findByText("Stream 1")).toBeTruthy();

    // Select mode and its selection don't come back after leaving.
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 1" }));
    expect(screen.getByText("1 selected")).toBeTruthy();
    await act(async () => {
      rerender(view("hidden"));
    });
    await act(async () => {
      rerender(view("visible"));
    });
    expect(
      screen.queryByRole("region", { name: "Selected analyses" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Select" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("loads the list again for a ?highlight= that arrives after it, before giving up on it", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    state.listJobs.mockResolvedValueOnce(page(history(2)));
    const { rerender } = render(<LibraryView />);
    await screen.findByText("Stream 1");

    // A job made on another page since, and a link to it.
    const fresh = makeSummary({ job_id: "job_fresh", title: "Fresh stream" });
    state.listJobs.mockResolvedValue(page([fresh, ...history(2)]));
    state.searchParams = new URLSearchParams("highlight=job_fresh");
    window.history.replaceState(null, "", "/library?highlight=job_fresh");
    await act(async () => {
      rerender(<LibraryView />);
    });

    expect(await screen.findByText("Fresh stream")).toBeTruthy();
    const tile = document.getElementById("library-job-job_fresh");
    await waitFor(() =>
      expect(tile?.firstElementChild?.className).toContain("outline-accent"),
    );
    expect(scrolled.mock.contexts).toContain(tile);
  });

  it("keeps other query params when switching views, and leaves history entries alone on Back/Forward", async () => {
    const running = channelJob("j1", {
      state: "running",
      title: "Running stream",
      progress: {
        stage: "fetching_clips",
        stage_index: 2,
        stage_count: 6,
        stage_fraction: null,
        message: "Fetching viewer clips",
      },
    });
    const done = channelJob("j2", { state: "done", title: "Done stream" });
    serveLibrary([running, done]);
    state.searchParams = new URLSearchParams("state=running&channel=user_002");
    window.history.replaceState(
      null,
      "",
      "/library?state=running&channel=user_002",
    );

    const { rerender } = render(<LibraryView />);
    await screen.findByText("Running stream");

    // A user layout switch clears only the channel; the state filter stays in the URL.
    await act(async () => {
      fireEvent.click(viewOption("By channel"));
    });
    await waitFor(() => expect(state.listJobChannels).toHaveBeenCalled());
    expect(window.location.search).toBe("?state=running");

    // Back/Forward to a history entry with its own state and channel: the URL entry keeps its
    // query params and the list follows the URL's filter, not the one left on screen.
    state.searchParams = new URLSearchParams("state=done&channel=user_002");
    window.history.replaceState(
      null,
      "",
      "/library?state=done&channel=user_002",
    );
    await act(async () => {
      rerender(<LibraryView />);
    });
    await waitFor(() =>
      expect(state.listJobs).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: "done", channel: "user_002" }),
      ),
    );
    expect(window.location.search).toBe("?state=done&channel=user_002");
  });
});
