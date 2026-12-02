// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTO_FIRST_CHECK_MS,
  AUTO_TICK_MS,
} from "@/components/channels/auto-process";
import { resetLedgerCache } from "@/components/channels/queue-ledger";
import { ToastProvider } from "@/components/ui/toast";
import type { ChannelVod, CreateJobRequest } from "@/lib/api/types";
import {
  readTrackedChannels,
  setAutoProcess,
  trackChannel,
} from "@/lib/tracked-channels";

import { AutoProcessor, autoQueuedMessage } from "./auto-processor";

const api = vi.hoisted(() => ({
  getChannelVods: vi.fn(),
  getJobStatuses: vi.fn(),
  createJob: vi.fn(),
  getProfiles: vi.fn(),
  getHealth: vi.fn(),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return { ...actual, getApiClient: () => api };
});

function vod(id: string, created: string): ChannelVod {
  return {
    video_id: id,
    title: `Stream ${id}`,
    created_at: created,
    duration_s: 3600,
    thumbnail_url: null,
    url: `https://www.twitch.tv/videos/${id}`,
    view_count: 1,
    analyzed: false,
    last_job_id: null,
    active_job_id: null,
  };
}

describe("AutoProcessor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    resetLedgerCache();
    api.getChannelVods.mockImplementation(async (login: string) => ({
      channel: {
        broadcaster_id: "b",
        login,
        display_name: "User_001",
        profile_image_url: null,
      },
      vods: [
        vod("new", "2026-11-30T11:00:00Z"),
        vod("old", "2026-11-20T18:00:00Z"),
      ],
      truncated: false,
    }));
    api.getJobStatuses.mockResolvedValue([]);
    api.createJob.mockImplementation(async (request: CreateJobRequest) => ({
      job: {
        job_id: `job_${request.vod.split("/").pop()}`,
        state: "queued",
        progress: null,
      },
      created: true,
    }));
    api.getProfiles.mockRejectedValue(new Error("offline"));
    api.getHealth.mockRejectedValue(new Error("offline"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    window.localStorage.clear();
    resetLedgerCache();
  });

  it("queues a tracked channel's new VODs shortly after the app opens and says so", async () => {
    trackChannel({
      login: "user_001",
      display_name: "User_001",
      profile_image_url: null,
    });
    setAutoProcess("user_001", true, "2026-11-29T18:00:00Z");
    render(
      <ToastProvider>
        <AutoProcessor />
      </ToastProvider>,
    );
    expect(api.getChannelVods).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_FIRST_CHECK_MS);
    });
    expect(api.createJob).toHaveBeenCalledTimes(1);
    expect(api.createJob.mock.calls[0][0].vod).toBe(
      "https://www.twitch.tv/videos/new",
    );
    expect(screen.getByText("Queued 1 new VOD from User_001.")).toBeTruthy();

    // The next ticks aren't due yet (one check per interval across tabs).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_TICK_MS);
    });
    expect(api.getChannelVods).toHaveBeenCalledTimes(1);
  });

  it("still says what it queued when the shell went away during the check", async () => {
    trackChannel({
      login: "user_001",
      display_name: "User_001",
      profile_image_url: null,
    });
    setAutoProcess("user_001", true, "2026-11-29T18:00:00Z");
    let finish: () => void = () => {};
    api.createJob.mockImplementation(
      (request: CreateJobRequest) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              job: {
                job_id: `job_${request.vod.split("/").pop()}`,
                state: "queued",
                progress: null,
              },
              created: true,
            });
        }),
    );
    // The toasts live in the root layout; the shell (and its checker) comes and goes.
    const view = render(
      <ToastProvider>
        <AutoProcessor />
      </ToastProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_FIRST_CHECK_MS);
    });
    expect(api.createJob).toHaveBeenCalledTimes(1);
    // An app page gives way to a focus page while the job is being created.
    view.rerender(<ToastProvider>{null}</ToastProvider>);
    await act(async () => {
      finish();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("Queued 1 new VOD from User_001.")).toBeTruthy();
  });

  it("asks nothing while no channel has the switch on, and stops when unmounted", async () => {
    trackChannel({
      login: "user_001",
      display_name: "u",
      profile_image_url: null,
    });
    const { unmount } = render(<AutoProcessor />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_FIRST_CHECK_MS + AUTO_TICK_MS);
    });
    expect(api.getChannelVods).not.toHaveBeenCalled();

    unmount();
    setAutoProcess("user_001", true, "2026-11-29T18:00:00Z");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * AUTO_TICK_MS);
    });
    expect(api.getChannelVods).not.toHaveBeenCalled();
    expect(readTrackedChannels()[0].auto_process).not.toBeNull();
  });
});

describe("autoQueuedMessage", () => {
  const channel = (name: string) => ({
    login: name.toLowerCase(),
    display_name: name,
    profile_image_url: null,
    added_at: "",
    seen_vod_ids: null,
    auto_process: null,
  });

  it("names the channel, or counts them", () => {
    expect(autoQueuedMessage([{ channel: channel("A"), count: 2 }])).toBe(
      "Queued 2 new VODs from A.",
    );
    expect(
      autoQueuedMessage([
        { channel: channel("A"), count: 1 },
        { channel: channel("B"), count: 2 },
      ]),
    ).toBe("Queued 3 new VODs from 2 channels.");
  });
});
