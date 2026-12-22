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
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError, SERVER_UNREACHABLE_MESSAGE } from "@/lib/api/client";
import type {
  AnalysisWarning,
  JobRenderSummary,
  JobSummary,
  Progress,
  State,
} from "@/lib/api/types";

import {
  DeleteJobDialog,
  deleteUnitLabel,
  deleteWording,
  JobDetailsDialog,
  ReanalyzeDialog,
  type DeleteRequest,
} from "./job-dialogs";

const getJob = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return { ...actual, getApiClient: () => ({ getJob }) };
});

afterEach(() => {
  cleanup();
  getJob.mockReset();
});

function summary(overrides: Partial<JobSummary> = {}): JobSummary {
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

function renderSummary(
  state: State,
  kind: JobRenderSummary["kind"] = "export",
): JobRenderSummary {
  return {
    render_id: "render_1",
    kind,
    candidate_id: kind === "export" ? "c001" : null,
    state,
    file_available: state === "done",
    download_url: null,
    duration_s: 30,
    created_at: "2026-11-26T15:00:00Z",
    finished_at: null,
  };
}

function progress(overrides: Partial<Progress> = {}): Progress {
  return {
    stage: "fetching_clips",
    stage_index: 2,
    stage_count: 6,
    stage_fraction: null,
    message: "Fetching viewer clips",
    ...overrides,
  };
}

function deleteRequest(overrides: Partial<DeleteRequest> = {}): DeleteRequest {
  return {
    jobs: [summary()],
    all: false,
    skipped: 0,
    wholeRows: null,
    deleteExports: false,
    pending: false,
    error: null,
    report: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The value in the details list next to a label. */
function field(scope: HTMLElement, label: string): string | null {
  return within(scope).getByText(label).nextElementSibling?.textContent ?? null;
}

function threeJobs(): JobSummary[] {
  return [
    summary({
      job_id: "job_1",
      title: "Stream 1",
      export_count: 0,
      highlights_count: 0,
    }),
    summary({
      job_id: "job_2",
      title: "Stream 2",
      export_count: 0,
      highlights_count: 0,
    }),
    summary({
      job_id: "job_3",
      title: "Stream 3",
      export_count: 0,
      highlights_count: 0,
    }),
  ];
}

describe("JobDetailsDialog", () => {
  it("lists a finished job's details and links, and closes from its buttons and Escape", () => {
    const onClose = vi.fn();
    render(
      <JobDetailsDialog
        job={summary({
          video_path: "D:\\vods\\friday.mp4",
          candidate_count: 7,
          export_count: 4,
          missing_export_count: 1,
          highlights_count: 2,
          missing_highlights_count: 0,
          duration_s: 3661,
        })}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    expect(within(dialog).getByText("user_001")).toBeTruthy();
    expect(field(dialog, "Status")).toBe("Done");
    expect(field(dialog, "Analyzed")).toBe("Nov 26, 2026 · 15:02 UTC");
    expect(field(dialog, "VOD ID")).toContain("9000000001");
    const vod = within(dialog).getByRole("link", { name: /9000000001/ });
    expect(vod.getAttribute("href")).toBe(
      "https://www.twitch.tv/videos/9000000001",
    );
    expect(vod.getAttribute("target")).toBe("_blank");
    expect(vod.textContent).toContain("(opens Twitch)");
    expect(field(dialog, "Length")).toBe("1:01:01");
    expect(field(dialog, "Moments")).toBe("7");
    expect(field(dialog, "Exported clips")).toBe("4 (1 missing on disk)");
    expect(field(dialog, "Highlights")).toBe("2");
    expect(field(dialog, "Warnings")).toBe("None");
    expect(field(dialog, "File")).toBe("friday.mp4");
    expect(within(dialog).getByText("friday.mp4").getAttribute("title")).toBe(
      "D:\\vods\\friday.mp4",
    );
    expect(
      within(dialog)
        .getByRole("link", { name: "Open results" })
        .getAttribute("href"),
    ).toBe("/jobs/job_1/results");

    const closes = within(dialog).getAllByRole("button", { name: "Close" });
    expect(closes).toHaveLength(2);
    fireEvent.click(closes[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(closes[1]);
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("shows a running job's progress and a queued job's place in line", () => {
    const running = summary({
      state: "running",
      result_available: false,
      progress: progress({
        overall_fraction: 0.5,
        eta_s: 240,
        message: "Fetching viewer clips",
      }),
    });
    const { rerender } = render(
      <JobDetailsDialog job={running} onClose={() => {}} />,
    );
    let dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    expect(field(dialog, "Status")).toBe(
      "Running · 50% · Fetching viewer clips · ~4 min left",
    );
    expect(
      within(dialog)
        .getByRole("link", { name: "View progress" })
        .getAttribute("href"),
    ).toBe("/jobs/job_1/results");

    rerender(
      <JobDetailsDialog
        job={summary({
          state: "queued",
          result_available: false,
          queue_position: 2,
        })}
        onClose={() => {}}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Synthetic stream 1" });
    expect(field(dialog, "Status")).toBe("Queued · 2nd in line");
    expect(
      within(dialog).getByRole("link", { name: "View progress" }),
    ).toBeTruthy();

    rerender(
      <JobDetailsDialog
        job={summary({
          state: "queued",
          result_available: false,
          queue_position: null,
        })}
        onClose={() => {}}
      />,
    );
    expect(field(screen.getByRole("dialog"), "Status")).toBe("Queued");
  });

  it("shows why a job failed and offers its status page", () => {
    const { rerender } = render(
      <JobDetailsDialog
        job={summary({
          state: "failed",
          result_available: false,
          error: {
            code: "vod_unavailable",
            message: "This VOD isn't available on Twitch.",
            details: null,
          },
        })}
        onClose={() => {}}
      />,
    );
    let dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    expect(field(dialog, "Status")).toBe("Failed");
    expect(field(dialog, "Error")).toBe("This VOD isn't available on Twitch.");
    expect(
      within(dialog).getByRole("link", { name: "View status" }),
    ).toBeTruthy();

    rerender(
      <JobDetailsDialog
        job={summary({
          state: "failed",
          result_available: false,
          error: {
            code: "interrupted",
            message: "Stopped when the server restarted.",
            details: null,
          },
        })}
        onClose={() => {}}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Synthetic stream 1" });
    expect(field(dialog, "Status")).toBe("Interrupted");
    expect(field(dialog, "Error")).toBe("Stopped when the server restarted.");

    rerender(
      <JobDetailsDialog
        job={summary({
          state: "failed",
          result_available: false,
          error: { code: "failed", message: "  ", details: null },
        })}
        onClose={() => {}}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Synthetic stream 1" });
    expect(field(dialog, "Status")).toBe("Failed");
    expect(field(dialog, "Error")).toBe("The analysis stopped with an error.");
  });

  it("says when a finished job's result file is missing", () => {
    render(
      <JobDetailsDialog
        job={summary({ result_available: false })}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    expect(field(dialog, "Result")).toBe(
      "The saved result file is missing on disk.",
    );
    expect(
      within(dialog).getByRole("link", { name: "View status" }),
    ).toBeTruthy();
  });

  it("shows a dash for unknown moments and leaves out fields with no data", () => {
    render(
      <JobDetailsDialog
        job={summary({
          candidate_count: null,
          duration_s: null,
          export_count: 0,
          highlights_count: 0,
          video_path: null,
        })}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    expect(field(dialog, "Moments")).toBe("–");
    expect(field(dialog, "Exported clips")).toBe("0");
    expect(within(dialog).queryByText("Length")).toBeNull();
    expect(within(dialog).queryByText("Highlights")).toBeNull();
    expect(within(dialog).queryByText("File")).toBeNull();
  });

  it("loads a job's warnings, showing loading first, and skips the request when it has none", async () => {
    const pending = deferred<{ warnings: AnalysisWarning[] }>();
    getJob.mockReturnValueOnce(pending.promise);
    const { unmount } = render(
      <JobDetailsDialog
        job={summary({ job_id: "job_warn", warning_count: 2 })}
        onClose={() => {}}
      />,
    );
    let dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    expect(getJob).toHaveBeenCalledWith("job_warn");
    expect(field(dialog, "Warnings")).toBe("2 · loading…");

    await act(async () => {
      pending.resolve({
        warnings: [
          {
            code: "chat_missing",
            message: "Chat replay isn't available for this VOD.",
          },
          { code: "audio_quiet", message: "The audio is very quiet." },
        ],
      });
    });
    const list = within(dialog).getByRole("list");
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Chat replay isn't available for this VOD.",
      "The audio is very quiet.",
    ]);
    unmount();

    getJob.mockClear();
    render(
      <JobDetailsDialog
        job={summary({ job_id: "job_quiet", warning_count: 0 })}
        onClose={() => {}}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Synthetic stream 1" });
    expect(field(dialog, "Warnings")).toBe("None");
    expect(getJob).not.toHaveBeenCalled();
  });

  it("says when warnings couldn't be loaded", async () => {
    getJob.mockRejectedValueOnce(new Error("network"));
    render(
      <JobDetailsDialog
        job={summary({ warning_count: 2 })}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    await waitFor(() =>
      expect(field(dialog, "Warnings")).toBe("2 (couldn't load them)"),
    );
  });

  it("links YouTube videos to YouTube and labels them as a Video ID", () => {
    render(
      <JobDetailsDialog
        job={summary({ video_id: "yt-dQw4w9WgXcQ" })}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Synthetic stream 1",
    });
    expect(within(dialog).getByText("Video ID")).toBeTruthy();
    expect(within(dialog).queryByText("VOD ID")).toBeNull();
    const link = within(dialog).getByRole("link", { name: /dQw4w9WgXcQ/ });
    expect(link.getAttribute("href")).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    );
    expect(link.textContent).toContain("(opens YouTube)");
  });

  it("falls back to the file name and login, or the VOD id, for the heading", () => {
    const { rerender } = render(
      <JobDetailsDialog
        job={summary({
          title: null,
          video_path: "/vods/friday.mp4",
          broadcaster_display_name: null,
          broadcaster_login: "streamer_login",
        })}
        onClose={() => {}}
      />,
    );
    let dialog = screen.getByRole("dialog", { name: "friday.mp4" });
    expect(within(dialog).getByText("streamer_login")).toBeTruthy();

    rerender(
      <JobDetailsDialog
        job={summary({
          title: "  ",
          video_path: null,
          broadcaster_display_name: null,
          broadcaster_login: null,
        })}
        onClose={() => {}}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "VOD 9000000001" });
    expect(dialog.getAttribute("aria-describedby")).toBeNull();
  });
});

describe("DeleteJobDialog", () => {
  it("confirms deleting one analysis, its rendered files, and calls the callbacks", () => {
    const onChange = vi.fn();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const job = summary({
      video_path: "D:\\vods\\friday.mp4",
      export_count: 2,
      highlights_count: 1,
    });
    const { rerender } = render(
      <DeleteJobDialog
        request={deleteRequest({ jobs: [job] })}
        onChange={onChange}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete this analysis?",
    });
    expect(within(dialog).getByText("Synthetic stream 1")).toBeTruthy();
    const text = dialog.textContent ?? "";
    expect(text).toContain(
      "Removes this analysis and its clips from the library.",
    );
    expect(text).toContain(
      "The finished clips and highlights are kept unless you tick the box.",
    );
    expect(text).toContain(
      "Downloaded chat and audio are kept, and the original video isn't touched, nor your video file friday.mp4.",
    );
    expect(within(dialog).queryByRole("alert")).toBeNull();

    const checkbox = within(dialog).getByRole("checkbox", {
      name: "Also delete its 2 clips and 1 highlights video",
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenCalledWith(true);

    rerender(
      <DeleteJobDialog
        request={deleteRequest({ jobs: [job], deleteExports: true })}
        onChange={onChange}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    const checked = within(screen.getByRole("dialog")).getByRole("checkbox", {
      name: "Also delete its 2 clips and 1 highlights video",
    }) as HTMLInputElement;
    expect(checked.checked).toBe(true);
    fireEvent.click(checked);
    expect(onChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("disables its controls while deleting and ignores Escape and close", () => {
    const onChange = vi.fn();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <DeleteJobDialog
        request={deleteRequest({ pending: true })}
        onChange={onChange}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete this analysis?",
    });
    expect(
      within(dialog).getByRole("button", { name: "Deleting…" }),
    ).toHaveProperty("disabled", true);
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toHaveProperty("disabled", true);
    expect(
      within(dialog).getByRole("checkbox", { name: /Also delete its/ }),
    ).toHaveProperty("disabled", true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Deleting…" }));
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("words multi-job deletes by whole rows and lists what stays", () => {
    const jobs = threeJobs();
    const onConfirm = vi.fn();
    const props = {
      onChange: () => {},
      onConfirm,
      onClose: () => {},
    };
    const { rerender } = render(
      <DeleteJobDialog
        request={deleteRequest({
          jobs,
          all: false,
          wholeRows: true,
          skipped: 1,
        })}
        {...props}
      />,
    );
    let dialog = screen.getByRole("dialog", { name: "Delete 3 VODs?" });
    expect(
      within(dialog).getByText("Stream 1, Stream 2 and 1 more"),
    ).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Removes these VODs' analyses and clips from the library.",
    );
    expect(dialog.textContent).toContain(
      "1 VOD stays: it's still being analyzed or rendering.",
    );
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete 3" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    rerender(
      <DeleteJobDialog
        request={deleteRequest({
          jobs,
          all: true,
          wholeRows: false,
          skipped: 2,
        })}
        {...props}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Clear all 3 analyses?" });
    expect(dialog.textContent).toContain(
      "Removes these analyses and their clips from the library. A VOD with an older analysis keeps that one in its place.",
    );
    expect(dialog.textContent).toContain(
      "2 analyses stay: they're still being analyzed or rendering.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Clear all" }),
    ).toBeTruthy();

    rerender(
      <DeleteJobDialog
        request={deleteRequest({ jobs: [summary()], wholeRows: false })}
        {...props}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Delete this analysis?" });
    expect(dialog.textContent).toContain(
      "Removes this analysis and its clips from the library. If the VOD has an older analysis, that one stays and takes its place.",
    );

    rerender(
      <DeleteJobDialog
        request={deleteRequest({ jobs: [summary()], wholeRows: true })}
        {...props}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Delete this VOD?" });
    expect(dialog.textContent).toContain(
      "Removes this VOD's analyses and clips from the library.",
    );
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("names the rendered files on the checkbox for one or several jobs", () => {
    const props = {
      onChange: () => {},
      onConfirm: () => {},
      onClose: () => {},
    };
    const { rerender } = render(
      <DeleteJobDialog
        request={deleteRequest({
          jobs: [summary({ export_count: 0, highlights_count: 1 })],
        })}
        {...props}
      />,
    );
    expect(
      screen.getByRole("checkbox", {
        name: "Also delete its 1 highlights video",
      }),
    ).toBeTruthy();

    const twoJobs = [
      summary({
        job_id: "job_1",
        title: "Stream 1",
        export_count: 1,
        highlights_count: 1,
      }),
      summary({
        job_id: "job_2",
        title: "Stream 2",
        export_count: 0,
        highlights_count: 0,
      }),
    ];
    rerender(
      <DeleteJobDialog request={deleteRequest({ jobs: twoJobs })} {...props} />,
    );
    expect(
      screen.getByRole("checkbox", {
        name: "Also delete their 2 rendered videos",
      }),
    ).toBeTruthy();

    rerender(
      <DeleteJobDialog
        request={deleteRequest({
          jobs: [
            summary({
              job_id: "job_1",
              title: "Stream 1",
              export_count: 1,
              highlights_count: 0,
            }),
            summary({
              job_id: "job_2",
              title: "Stream 2",
              export_count: 0,
              highlights_count: 0,
            }),
          ],
        })}
        {...props}
      />,
    );
    expect(
      screen.getByRole("checkbox", {
        name: "Also delete their 1 rendered video",
      }),
    ).toBeTruthy();
  });

  it("blocks deleting while a render is in progress and says why", () => {
    const props = {
      onChange: () => {},
      onConfirm: () => {},
      onClose: () => {},
    };
    const rendering = summary({ exports: [renderSummary("running")] });
    const { rerender } = render(
      <DeleteJobDialog
        request={deleteRequest({ jobs: [rendering] })}
        {...props}
      />,
    );
    let dialog = screen.getByRole("dialog", {
      name: "Delete this analysis?",
    });
    expect(dialog.textContent).toContain(
      "A clip or highlights video of this analysis is rendering. Wait for it to finish before deleting.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Delete" }),
    ).toHaveProperty("disabled", true);

    const twoJobs = [
      summary({ job_id: "job_1", title: "Stream 1" }),
      summary({
        job_id: "job_2",
        title: "Stream 2",
        highlights: [renderSummary("running", "highlights")],
      }),
    ];
    rerender(
      <DeleteJobDialog request={deleteRequest({ jobs: twoJobs })} {...props} />,
    );
    dialog = screen.getByRole("dialog", { name: "Delete 2 analyses?" });
    expect(dialog.textContent).toContain(
      "A clip or highlights video of one of these analyses is rendering. Wait for it to finish before deleting.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Delete 2" }),
    ).toHaveProperty("disabled", true);

    // A queued render is cancelled with the analysis, so it doesn't block.
    const queued = summary({ exports: [renderSummary("queued")] });
    rerender(
      <DeleteJobDialog
        request={deleteRequest({ jobs: [queued] })}
        {...props}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Delete this analysis?" });
    expect(
      within(dialog).getByRole("button", { name: "Delete" }),
    ).toHaveProperty("disabled", false);
  });

  it("disables deleting when there is nothing to delete", () => {
    render(
      <DeleteJobDialog
        request={deleteRequest({ jobs: [], wholeRows: true })}
        onChange={() => {}}
        onConfirm={() => {}}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Delete this VOD?" });
    expect(within(dialog).queryByText("Synthetic stream 1")).toBeNull();
    expect(
      within(dialog).getByRole("button", { name: "Delete" }),
    ).toHaveProperty("disabled", true);
  });

  it("shows a failure, then a partial report with a Try again button", () => {
    const jobs = threeJobs();
    const onConfirm = vi.fn();
    const props = {
      onChange: () => {},
      onConfirm,
      onClose: () => {},
    };
    const { rerender } = render(
      <DeleteJobDialog
        request={deleteRequest({
          jobs,
          all: true,
          wholeRows: false,
          error: "The server refused.",
        })}
        {...props}
      />,
    );
    let dialog = screen.getByRole("dialog", { name: "Clear all 3 analyses?" });
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "The server refused.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Clear all" }),
    ).toBeTruthy();

    rerender(
      <DeleteJobDialog
        request={deleteRequest({
          jobs,
          all: true,
          wholeRows: false,
          report: {
            deleted: 1,
            total: 3,
            reasons: ["A clip is rendering.", "Permission denied."],
          },
        })}
        {...props}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Clear all 3 analyses?" });
    const alert = within(dialog).getByRole("alert");
    expect(alert.textContent).toContain(
      "Deleted 1 of 3 analyses. 2 couldn't be deleted:",
    );
    expect(
      within(alert)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["A clip is rendering.", "Permission denied."]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    rerender(
      <DeleteJobDialog
        request={deleteRequest({
          jobs: threeJobs(),
          all: true,
          wholeRows: true,
          report: { deleted: 2, total: 4, reasons: ["Locked."] },
        })}
        {...props}
      />,
    );
    dialog = screen.getByRole("dialog", { name: "Clear all 3 VODs?" });
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "Deleted 2 of 4 VODs. 2 couldn't be deleted:",
    );
  });
});

describe("deleteWording and deleteUnitLabel", () => {
  it("names units as VODs only when the server deletes whole rows", () => {
    expect(deleteUnitLabel(1, true)).toBe("1 VOD");
    expect(deleteUnitLabel(2, true)).toBe("2 VODs");
    expect(deleteUnitLabel(1, false)).toBe("1 analysis");
    expect(deleteUnitLabel(3, null)).toBe("3 analyses");
  });

  it("words the title and confirm button by count, scope and server", () => {
    const job = summary();
    expect(deleteWording({ jobs: [job], all: false, wholeRows: true })).toEqual(
      {
        title: "Delete this VOD?",
        confirm: "Delete",
      },
    );
    expect(deleteWording({ jobs: [job], all: false, wholeRows: null })).toEqual(
      {
        title: "Delete this analysis?",
        confirm: "Delete",
      },
    );
    const three = [
      job,
      summary({ job_id: "job_2" }),
      summary({ job_id: "job_3" }),
    ];
    expect(
      deleteWording({ jobs: three, all: false, wholeRows: false }),
    ).toEqual({
      title: "Delete 3 analyses?",
      confirm: "Delete 3",
    });
    expect(deleteWording({ jobs: three, all: true, wholeRows: true })).toEqual({
      title: "Clear all 3 VODs?",
      confirm: "Clear all",
    });
  });
});

describe("ReanalyzeDialog", () => {
  it("confirms re-analyzing a finished job, locking the dialog while it starts", async () => {
    const pending = deferred<void>();
    const onConfirm = vi.fn(() => pending.promise);
    const onClose = vi.fn();
    render(
      <ReanalyzeDialog
        job={summary()}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Analyze this video again?",
    });
    expect(within(dialog).getByText("Synthetic stream 1")).toBeTruthy();
    expect(dialog.textContent).toContain(
      "A new analysis runs with the same options and renders its top clips again, and its progress opens. It replaces this one in the Library; these results and their clips stay on disk.",
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Re-analyze" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(
      within(dialog).getByRole("button", { name: "Starting…" }),
    ).toHaveProperty("disabled", true);
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toHaveProperty("disabled", true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve();
    });
  });

  it("shows the failed-job explanation and closes from Cancel, Close and Escape", () => {
    const onClose = vi.fn();
    render(
      <ReanalyzeDialog
        job={summary({
          state: "failed",
          error: { code: "vod_unavailable", message: "Gone.", details: null },
        })}
        onConfirm={() => Promise.resolve()}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Analyze this video again?",
    });
    expect(dialog.textContent).toContain(
      "A new analysis runs with the same options, and its progress opens. It replaces this one in the Library.",
    );
    expect(dialog.textContent).not.toContain("renders its top clips again");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("shows the server's reason when starting fails, and returns to Re-analyze", async () => {
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiRequestError(409, {
          code: "job_in_progress",
          message: "An analysis is already running for this VOD.",
          details: null,
        }),
      )
      .mockRejectedValueOnce(new Error("offline"));
    render(
      <ReanalyzeDialog
        job={summary()}
        onConfirm={onConfirm}
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Re-analyze" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "An analysis is already running for this VOD.",
    );
    const retry = screen.getByRole("button", { name: "Re-analyze" });
    expect(retry).toHaveProperty("disabled", false);

    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        `Couldn't start the new analysis. ${SERVER_UNREACHABLE_MESSAGE}`,
      ),
    );
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Re-analyze" })).toHaveProperty(
      "disabled",
      false,
    );
  });
});
