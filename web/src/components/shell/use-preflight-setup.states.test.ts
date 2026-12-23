// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PREFLIGHT_CHANGED_EVENT,
  downloadButtonLabel,
  formatMegabytes,
  installableMissingTools,
  problemChecks,
  stageBadgeText,
  usePreflightSetup,
} from "@/components/shell/use-preflight-setup";
import { ApiRequestError } from "@/lib/api/errors";
import type {
  PreflightCheck,
  PreflightReport,
  ToolSetupName,
  ToolSetupStatus,
} from "@/lib/api/types";

const state = vi.hoisted(() => ({
  mockMode: false,
  getPreflight: vi.fn<() => Promise<PreflightReport>>(),
  getToolSetup: vi.fn<() => Promise<ToolSetupStatus>>() as
    ReturnType<typeof vi.fn<() => Promise<ToolSetupStatus>>> | undefined,
  startToolSetup:
    vi.fn<
      (request?: {
        tools?: ToolSetupName[];
      }) => Promise<{ setup: ToolSetupStatus; started: boolean }>
    >(),
}));

vi.mock("@/lib/api/client", () => ({
  isMockMode: () => state.mockMode,
  getApiClient: () => ({
    getPreflight: state.getPreflight,
    getToolSetup: state.getToolSetup,
    startToolSetup: state.startToolSetup,
  }),
}));

function check(
  name: string,
  status: PreflightCheck["status"],
  overrides: Partial<PreflightCheck> = {},
): PreflightCheck {
  return {
    name,
    label: name,
    status,
    message: `${name} message`,
    fix: null,
    source: null,
    ...overrides,
  };
}

function report(checks: PreflightCheck[]): PreflightReport {
  return { status: "ok", checks };
}

const OK_REPORT = report([check("ffmpeg", "ok")]);
const FFmpeg_MISSING = report([
  check("ffmpeg", "fail"),
  check("captions", "warn"),
]);

function setupStatus(
  setupState: ToolSetupStatus["state"],
  overrides: Partial<ToolSetupStatus> = {},
): ToolSetupStatus {
  return {
    state: setupState,
    items: [],
    error: null,
    started_at: null,
    updated_at: "2026-11-26T00:00:00Z",
    finished_at: null,
    ...overrides,
  };
}

function toolItem(
  tool: ToolSetupName,
  stage: string,
): ToolSetupStatus["items"][number] {
  return {
    tool,
    label: tool === "ffmpeg" ? "FFmpeg & FFprobe" : tool,
    stage,
    message: "",
    bytes_downloaded: null,
    bytes_total: null,
    fraction: null,
    error: null,
  };
}

const flush = () => act(async () => undefined);

beforeEach(() => {
  state.mockMode = false;
  state.getPreflight.mockResolvedValue(OK_REPORT);
  state.getToolSetup = vi
    .fn<() => Promise<ToolSetupStatus>>()
    .mockResolvedValue(setupStatus("idle"));
  state.startToolSetup.mockResolvedValue({
    setup: setupStatus("idle"),
    started: true,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("problemChecks", () => {
  it("is empty without a report and lists failures first, keeping order within a status", () => {
    expect(problemChecks(null)).toEqual([]);
    const input = report([
      check("captions", "warn"),
      check("ffmpeg", "fail"),
      check("deno", "ok"),
      check("twitch_downloader", "fail"),
      check("twitch_credentials", "warn"),
    ]);
    expect(problemChecks(input).map((c) => c.name)).toEqual([
      "ffmpeg",
      "twitch_downloader",
      "captions",
      "twitch_credentials",
    ]);
  });
});

describe("installableMissingTools", () => {
  it("offers only downloadable tools whose path the user did not configure", () => {
    const problems = [
      check("ffmpeg", "fail"),
      check("twitch_downloader", "warn", { source: "config" }),
      check("deno", "warn", { source: "managed" }),
      check("twitch_credentials", "fail"),
      check("captions", "warn"),
    ];
    expect(installableMissingTools(problems)).toEqual(["ffmpeg", "deno"]);
    expect(installableMissingTools([])).toEqual([]);
  });
});

describe("formatMegabytes, downloadButtonLabel and stageBadgeText", () => {
  it("formats bytes as one-decimal megabytes", () => {
    expect(formatMegabytes(0)).toBe("0.0 MB");
    expect(formatMegabytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatMegabytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(formatMegabytes(100 * 1024 * 1024)).toBe("100.0 MB");
  });

  it("prefers running, then a lost poll, then an error, over the tool names", () => {
    expect(downloadButtonLabel(["ffmpeg"], true, true, true)).toBe(
      "Downloading tools...",
    );
    expect(downloadButtonLabel(["ffmpeg"], false, true, true)).toBe(
      "Check setup status",
    );
    expect(downloadButtonLabel(["ffmpeg"], false, true, false)).toBe(
      "Try again",
    );
    expect(downloadButtonLabel(["ffmpeg"], false, false, false)).toBe(
      "Download FFmpeg & FFprobe",
    );
    expect(
      downloadButtonLabel(["twitch_downloader"], false, false, false),
    ).toBe("Download TwitchDownloaderCLI");
    expect(downloadButtonLabel(["deno"], false, false, false)).toBe(
      "Download Deno",
    );
    expect(downloadButtonLabel([], false, false, false)).toBe(
      "Download missing tools",
    );
    expect(downloadButtonLabel(["ffmpeg", "deno"], false, false, false)).toBe(
      "Download missing tools",
    );
  });

  it("names every known stage and passes unknown ones through", () => {
    expect(stageBadgeText("queued")).toBe("Queued");
    expect(stageBadgeText("checking")).toBe("Checking");
    expect(stageBadgeText("downloading")).toBe("Downloading");
    expect(stageBadgeText("verifying")).toBe("Verifying SHA-256");
    expect(stageBadgeText("extracting")).toBe("Extracting");
    expect(stageBadgeText("done")).toBe("Installed");
    expect(stageBadgeText("skipped")).toBe("Already installed");
    expect(stageBadgeText("failed")).toBe("Failed");
    expect(stageBadgeText("something-new")).toBe("something-new");
  });
});

describe("usePreflightSetup loading", () => {
  it("does nothing in browser mock mode", async () => {
    state.mockMode = true;
    const { result } = renderHook(() => usePreflightSetup());
    await flush();
    expect(result.current.browserMock).toBe(true);
    expect(result.current.report).toBeNull();
    expect(result.current.visible).toBe(false);
    expect(state.getPreflight).not.toHaveBeenCalled();
    expect(state.getToolSetup).not.toHaveBeenCalled();
  });

  it("turns a report with problems into the visible install panel state", async () => {
    state.getPreflight.mockResolvedValue(FFmpeg_MISSING);
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).not.toBeNull());

    expect(result.current.problems.map((c) => c.name)).toEqual([
      "ffmpeg",
      "captions",
    ]);
    expect(result.current.missingTools).toEqual(["ffmpeg"]);
    expect(result.current.hasFailure).toBe(true);
    expect(result.current.visible).toBe(true);
    expect(result.current.showInstallPanel).toBe(true);
    expect(result.current.loadFailed).toBe(false);
    expect(result.current.running).toBe(false);
  });

  it("stays hidden when every check passes", async () => {
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).not.toBeNull());
    expect(result.current.problems).toEqual([]);
    expect(result.current.hasFailure).toBe(false);
    expect(result.current.visible).toBe(false);
    expect(result.current.showInstallPanel).toBe(false);
    expect(result.current.showCompleted).toBe(false);
  });

  it("marks a failed load until applyReport supplies fresh checks", async () => {
    state.getPreflight.mockRejectedValue(new Error("down"));
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.report).toBeNull();
    expect(result.current.visible).toBe(false);

    act(() => result.current.applyReport(FFmpeg_MISSING));
    expect(result.current.loadFailed).toBe(false);
    expect(result.current.missingTools).toEqual(["ffmpeg"]);
  });

  it("works when the backend has no tool-setup endpoint", async () => {
    state.getToolSetup = undefined;
    state.getPreflight.mockResolvedValue(FFmpeg_MISSING);
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).not.toBeNull());
    expect(result.current.setup).toBeNull();
    expect(result.current.running).toBe(false);
    expect(result.current.missingTools).toEqual(["ffmpeg"]);
  });

  it("adopts a download already running when the page loads", async () => {
    state.getToolSetup?.mockResolvedValue(
      setupStatus("running", {
        items: [
          toolItem("ffmpeg", "downloading"),
          toolItem("twitch_downloader", "queued"),
        ],
      }),
    );
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.setup?.state).toBe("running"));
    expect(result.current.running).toBe(true);
    expect(result.current.visible).toBe(true);
    expect(result.current.announcement).toBe(
      "FFmpeg & FFprobe: Downloading. twitch_downloader: Queued",
    );
  });

  it("surfaces a failed earlier download and its announcement", async () => {
    state.getToolSetup?.mockResolvedValue(
      setupStatus("failed", {
        items: [toolItem("ffmpeg", "failed")],
        error: {
          code: "download_failed",
          message: "Checksum mismatch",
          details: null,
        },
      }),
    );
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.setup?.state).toBe("failed"));
    expect(result.current.setupError).toBe("Checksum mismatch");
    expect(result.current.running).toBe(false);
    expect(result.current.showInstallPanel).toBe(true);
    expect(result.current.announcement).toBe("FFmpeg & FFprobe: Failed");
  });

  it("refreshes on the changed event and keeps the old checks when that fails", async () => {
    state.getPreflight.mockResolvedValueOnce(FFmpeg_MISSING);
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).toBe(FFmpeg_MISSING));

    state.getPreflight.mockResolvedValueOnce(OK_REPORT);
    await act(async () => {
      window.dispatchEvent(new Event(PREFLIGHT_CHANGED_EVENT));
    });
    await waitFor(() => expect(result.current.report).toBe(OK_REPORT));

    state.getPreflight.mockRejectedValueOnce(new Error("down"));
    await act(async () => {
      window.dispatchEvent(new Event(PREFLIGHT_CHANGED_EVENT));
    });
    await flush();
    expect(result.current.report).toBe(OK_REPORT);
    expect(result.current.loadFailed).toBe(false);
  });
});

describe("usePreflightSetup downloading", () => {
  it("starts the missing tools, then refreshes the checks when done at once", async () => {
    state.getPreflight
      .mockResolvedValueOnce(FFmpeg_MISSING)
      .mockResolvedValueOnce(OK_REPORT);
    state.startToolSetup.mockResolvedValue({
      setup: setupStatus("done", { items: [toolItem("ffmpeg", "done")] }),
      started: true,
    });
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() =>
      expect(result.current.missingTools).toEqual(["ffmpeg"]),
    );

    await act(async () => {
      await result.current.startDownload();
    });
    expect(state.startToolSetup).toHaveBeenCalledWith({ tools: ["ffmpeg"] });
    expect(result.current.setup?.state).toBe("done");
    expect(result.current.completedInstall).toBe(true);
    expect(result.current.report).toBe(OK_REPORT);
    expect(result.current.showCompleted).toBe(true);
    expect(result.current.running).toBe(false);
  });

  it("starts every tool when none is reported missing", async () => {
    state.getPreflight.mockResolvedValue(report([check("captions", "warn")]));
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).not.toBeNull());

    await act(async () => {
      await result.current.startDownload();
    });
    expect(state.startToolSetup.mock.calls[0][0]).toBeUndefined();
  });

  it("reports a refused download in the server's words, and a lost server plainly", async () => {
    state.getPreflight.mockResolvedValue(FFmpeg_MISSING);
    state.startToolSetup.mockRejectedValueOnce(
      new ApiRequestError(422, {
        code: "invalid_request",
        message: "Unsupported platform for pinned builds.",
        details: null,
      }),
    );
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).not.toBeNull());

    await act(async () => {
      await result.current.startDownload();
    });
    expect(result.current.setupError).toBe(
      "Unsupported platform for pinned builds.",
    );
    expect(result.current.running).toBe(false);
    expect(result.current.showInstallPanel).toBe(true);

    state.startToolSetup.mockRejectedValueOnce(new Error("socket gone"));
    await act(async () => {
      await result.current.startDownload();
    });
    expect(result.current.setupError).toContain("Can't reach the server");
  });

  it("does not start a second download while one is running", async () => {
    state.getPreflight.mockResolvedValue(FFmpeg_MISSING);
    state.startToolSetup.mockResolvedValue({
      setup: setupStatus("running", {
        items: [toolItem("ffmpeg", "downloading")],
      }),
      started: true,
    });
    const { result } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).not.toBeNull());

    await act(async () => {
      await result.current.startDownload();
    });
    expect(result.current.running).toBe(true);

    await act(async () => {
      await result.current.startDownload();
    });
    expect(state.startToolSetup).toHaveBeenCalledTimes(1);
  });

  it("polls a running download to completion and refreshes the checks", async () => {
    vi.useFakeTimers();
    state.getPreflight
      .mockResolvedValueOnce(FFmpeg_MISSING)
      .mockResolvedValueOnce(OK_REPORT);
    state.startToolSetup.mockResolvedValue({
      setup: setupStatus("running", {
        items: [toolItem("ffmpeg", "downloading")],
      }),
      started: true,
    });
    const { result } = renderHook(() => usePreflightSetup());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.missingTools).toEqual(["ffmpeg"]);

    // The initial (idle) answer is consumed at mount; polls now report done.
    state.getToolSetup?.mockResolvedValue(
      setupStatus("done", { items: [toolItem("ffmpeg", "done")] }),
    );
    await act(async () => {
      await result.current.startDownload();
    });
    expect(result.current.running).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current.setup?.state).toBe("done");
    expect(result.current.completedInstall).toBe(true);
    expect(result.current.report).toBe(OK_REPORT);
    expect(result.current.showCompleted).toBe(true);
    expect(result.current.running).toBe(false);
  });

  it("gives up polling after repeated failures and recovers on request", async () => {
    vi.useFakeTimers();
    state.getPreflight.mockResolvedValue(FFmpeg_MISSING);
    state.startToolSetup.mockResolvedValue({
      setup: setupStatus("running", {
        items: [toolItem("ffmpeg", "downloading")],
      }),
      started: true,
    });
    const { result } = renderHook(() => usePreflightSetup());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await result.current.startDownload();
    });
    // Every poll fails: 1s, then backoff 1s, 2s, 4s to the fourth failure.
    state.getToolSetup?.mockRejectedValue(new Error("network down"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(result.current.pollLost).toBe(true);
    expect(result.current.running).toBe(false);
    expect(result.current.setupError).toContain(
      "Lost the connection while checking the tool setup.",
    );

    // "Check setup status" asks once more and finds the download done.
    state.getToolSetup?.mockResolvedValue(
      setupStatus("done", { items: [toolItem("ffmpeg", "done")] }),
    );
    state.getPreflight.mockResolvedValue(OK_REPORT);
    await act(async () => {
      await result.current.startDownload();
    });
    expect(result.current.pollLost).toBe(false);
    expect(result.current.setup?.state).toBe("done");
    expect(result.current.completedInstall).toBe(true);
    expect(result.current.report).toBe(OK_REPORT);
    expect(result.current.running).toBe(false);
  });
});

describe("usePreflightSetup in two places", () => {
  it("refreshes the top bar when the welcome's download is done", async () => {
    vi.useFakeTimers();
    state.getPreflight.mockResolvedValue(FFmpeg_MISSING);
    const topBar = renderHook(() => usePreflightSetup());
    const welcome = renderHook(() => usePreflightSetup());
    const settle = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await settle(0);
    expect(topBar.result.current.hasFailure).toBe(true);

    const items = [toolItem("ffmpeg", "downloading")];
    state.startToolSetup.mockResolvedValue({
      setup: setupStatus("running", { items }),
      started: true,
    });
    await act(() => welcome.result.current.startDownload());
    state.getPreflight.mockResolvedValue(OK_REPORT);
    state.getToolSetup?.mockResolvedValue(
      setupStatus("done", { items: [toolItem("ffmpeg", "done")] }),
    );
    await settle(1000);
    expect(welcome.result.current.report).toBe(OK_REPORT);
    expect(topBar.result.current.hasFailure).toBe(false);
  });
});

describe("usePreflightSetup cleanup", () => {
  it("stops listening for the changed event after unmount", async () => {
    const { result, unmount } = renderHook(() => usePreflightSetup());
    await waitFor(() => expect(result.current.report).not.toBeNull());
    const calls = state.getPreflight.mock.calls.length;
    unmount();

    await act(async () => {
      window.dispatchEvent(new Event(PREFLIGHT_CHANGED_EVENT));
    });
    expect(state.getPreflight.mock.calls.length).toBe(calls);
  });

  it("stops polling after unmount", async () => {
    vi.useFakeTimers();
    state.getToolSetup?.mockResolvedValue(
      setupStatus("running", { items: [toolItem("ffmpeg", "downloading")] }),
    );
    const { result, unmount } = renderHook(() => usePreflightSetup());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.setup?.state).toBe("running");
    const calls = state.getToolSetup?.mock.calls.length ?? 0;
    expect(calls).toBeGreaterThan(0);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(state.getToolSetup?.mock.calls.length).toBe(calls);
  });
});
