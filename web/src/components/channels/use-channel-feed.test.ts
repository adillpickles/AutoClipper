// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CHANNEL_VOD_LIMIT,
  channelLoadError,
  useChannelFeed,
  useJobStatuses,
} from "@/components/channels/use-channel-feed";
import { ApiRequestError } from "@/lib/api/errors";
import {
  SERVER_UNREACHABLE_MESSAGE,
  TWITCH_CREDENTIALS_MESSAGE,
} from "@/lib/api/errors";
import type {
  ChannelVod,
  ChannelVodsResponse,
  JobSummary,
} from "@/lib/api/types";
import { readTrackedChannels, trackChannel } from "@/lib/tracked-channels";

const state = vi.hoisted(() => ({
  getChannelVods:
    vi.fn<(login: string, limit?: number) => Promise<ChannelVodsResponse>>(),
  getJobStatuses: vi.fn<(ids: string[]) => Promise<JobSummary[]>>(),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({
      getChannelVods: state.getChannelVods,
      getJobStatuses: state.getJobStatuses,
    }),
  };
});

function vod(id: string): ChannelVod {
  return {
    video_id: id,
    title: `Stream ${id}`,
    created_at: "2026-11-20T18:00:00Z",
    duration_s: 7260,
    thumbnail_url: null,
    url: `https://www.twitch.tv/videos/${id}`,
    view_count: 100,
    analyzed: false,
    last_job_id: null,
    active_job_id: null,
  };
}

function listing(login: string, ids: string[]): ChannelVodsResponse {
  return {
    channel: {
      broadcaster_id: `b_${login}`,
      login,
      display_name: login,
      profile_image_url: null,
    },
    vods: ids.map(vod),
    truncated: false,
  };
}

function summary(overrides: Partial<JobSummary>): JobSummary {
  return {
    job_id: "job_x",
    video_id: "1",
    video_path: null,
    state: "queued",
    progress: null,
    title: null,
    broadcaster_id: null,
    broadcaster_display_name: null,
    duration_s: null,
    thumbnail_url: null,
    candidate_count: null,
    result_available: false,
    export_count: 0,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-11-28T12:00:00Z",
    started_at: null,
    updated_at: "2026-11-28T12:00:00Z",
    finished_at: null,
    queue_position: null,
    ...overrides,
  };
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  state.getChannelVods.mockReset();
  state.getJobStatuses.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("channelLoadError", () => {
  it("maps API error codes to kinds and keeps the server's words", () => {
    const notFound = new ApiRequestError(404, {
      code: "channel_not_found",
      message: "No channel like that.",
      details: null,
    });
    expect(channelLoadError(notFound)).toEqual({
      kind: "not_found",
      message: "No channel like that.",
      missing: [],
    });

    const invalid = new ApiRequestError(400, {
      code: "invalid_channel",
      message: "Bad login.",
      details: null,
    });
    expect(channelLoadError(invalid).kind).toBe("not_found");

    const upstream = new ApiRequestError(502, {
      code: "upstream_unavailable",
      message: "Twitch didn't answer.",
      details: null,
    });
    expect(channelLoadError(upstream)).toEqual({
      kind: "unavailable",
      message: "Twitch didn't answer.",
      missing: [],
    });
  });

  it("names the missing Twitch settings for a credentials error", () => {
    const named = new ApiRequestError(502, {
      code: "twitch_credentials_missing",
      message: "server words",
      details: { missing: ["TWITCH_CLIENT_ID"] },
    });
    expect(channelLoadError(named)).toEqual({
      kind: "no_credentials",
      message: TWITCH_CREDENTIALS_MESSAGE,
      missing: ["TWITCH_CLIENT_ID"],
    });

    const unnamed = new ApiRequestError(502, {
      code: "twitch_credentials_missing",
      message: "server words",
      details: null,
    });
    expect(channelLoadError(unnamed).missing).toEqual([
      "TWITCH_CLIENT_ID",
      "TWITCH_CLIENT_SECRET",
    ]);
  });

  it("calls anything else unreachable", () => {
    expect(channelLoadError(new Error("socket"))).toEqual({
      kind: "unavailable",
      message: SERVER_UNREACHABLE_MESSAGE,
      missing: [],
    });
    expect(channelLoadError("nope").message).toBe(SERVER_UNREACHABLE_MESSAGE);
    expect(channelLoadError(undefined).kind).toBe("unavailable");
  });
});

describe("useChannelFeed loading", () => {
  it("goes from loading to loaded, remembering the first listing as seen", async () => {
    trackChannel({
      login: "user_001",
      display_name: "User_001",
      profile_image_url: null,
    });
    const pending = deferred<ChannelVodsResponse>();
    state.getChannelVods.mockReturnValue(pending.promise);

    const { result } = renderHook(() => useChannelFeed(["user_001"]));
    expect(result.current.loads["user_001"]).toEqual({ status: "loading" });
    expect(state.getChannelVods).toHaveBeenCalledWith(
      "user_001",
      CHANNEL_VOD_LIMIT,
    );

    pending.resolve(listing("user_001", ["v2", "v1"]));
    await waitFor(() =>
      expect(result.current.loads["user_001"]?.status).toBe("loaded"),
    );
    const load = result.current.loads["user_001"];
    expect(
      load.status === "loaded" && load.data.vods.map((v) => v.video_id),
    ).toEqual(["v2", "v1"]);
    // Nothing was seen before this first listing, so nothing counts as new.
    expect(load.status === "loaded" && load.seen).toBeNull();
    expect(readTrackedChannels()[0].seen_vod_ids).toEqual(["v2", "v1"]);
  });

  it("marks VODs found after the first listing as new against the visit baseline", async () => {
    trackChannel({
      login: "user_001",
      display_name: "User_001",
      profile_image_url: null,
    });
    state.getChannelVods.mockResolvedValue(listing("user_001", ["v1"]));
    const { result } = renderHook(() => useChannelFeed(["user_001"]));
    await waitFor(() =>
      expect(result.current.loads["user_001"]?.status).toBe("loaded"),
    );

    state.getChannelVods.mockResolvedValue(listing("user_001", ["v2", "v1"]));
    act(() => result.current.reload("user_001"));
    await waitFor(() => {
      const load = result.current.loads["user_001"];
      expect(load.status === "loaded" && load.data.vods[0].video_id).toBe("v2");
    });
    const load = result.current.loads["user_001"];
    expect(load.status === "loaded" && [...(load.seen ?? [])]).toEqual(["v1"]);
  });

  it("puts a failed first listing into the error state", async () => {
    state.getChannelVods.mockRejectedValue(
      new ApiRequestError(404, {
        code: "channel_not_found",
        message: "No such channel.",
        details: null,
      }),
    );
    const { result } = renderHook(() => useChannelFeed(["ghost"]));
    await waitFor(() =>
      expect(result.current.loads["ghost"]?.status).toBe("error"),
    );
    const load = result.current.loads["ghost"];
    expect(load.status === "error" && load.error).toEqual({
      kind: "not_found",
      message: "No such channel.",
      missing: [],
    });
  });

  it("does nothing with no logins", async () => {
    const { result } = renderHook(() => useChannelFeed([]));
    await flush();
    expect(result.current.loads).toEqual({});
    expect(state.getChannelVods).not.toHaveBeenCalled();
  });
});

describe("useChannelFeed refresh", () => {
  it("reloads one channel loudly and replaces its data on failure", async () => {
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login, [`${login}-1`]),
    );
    const { result } = renderHook(() => useChannelFeed(["anna", "bert"]));
    await waitFor(() => {
      expect(result.current.loads["anna"]?.status).toBe("loaded");
      expect(result.current.loads["bert"]?.status).toBe("loaded");
    });

    const pending = deferred<ChannelVodsResponse>();
    state.getChannelVods.mockImplementation((login: string) =>
      login === "anna"
        ? pending.promise
        : Promise.resolve(listing(login, ["bert-2"])),
    );
    act(() => result.current.reload("anna"));
    // Only the reloaded channel shows a loading state.
    expect(result.current.loads["anna"]).toEqual({ status: "loading" });
    expect(result.current.loads["bert"]?.status).toBe("loaded");

    pending.reject(new Error("socket"));
    await waitFor(() =>
      expect(result.current.loads["anna"]?.status).toBe("error"),
    );
    const failed = result.current.loads["anna"];
    expect(failed.status === "error" && failed.error.kind).toBe("unavailable");
    expect(result.current.loads["bert"]?.status).toBe("loaded");
  });

  it("reloads every channel with no argument", async () => {
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login, ["v1"]),
    );
    const { result } = renderHook(() => useChannelFeed(["anna", "bert"]));
    await waitFor(() => {
      expect(result.current.loads["anna"]?.status).toBe("loaded");
      expect(result.current.loads["bert"]?.status).toBe("loaded");
    });

    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login, ["v2"]),
    );
    act(() => result.current.reload());
    expect(result.current.loads["anna"]).toEqual({ status: "loading" });
    expect(result.current.loads["bert"]).toEqual({ status: "loading" });
    await waitFor(() => {
      const anna = result.current.loads["anna"];
      expect(anna.status === "loaded" && anna.data.vods[0].video_id).toBe("v2");
    });
  });

  it("refreshes silently on focus only when the listing is old, keeping data on failure", async () => {
    state.getChannelVods.mockResolvedValue(listing("anna", ["v1"]));
    const { result } = renderHook(() => useChannelFeed(["anna"]));
    await waitFor(() =>
      expect(result.current.loads["anna"]?.status).toBe("loaded"),
    );
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);

    // A focus right away is too soon to list again.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);

    // After 30 s it lists again; a silent failure keeps what is shown.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
    state.getChannelVods.mockRejectedValue(new Error("down"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    clock.mockRestore();
    expect(state.getChannelVods).toHaveBeenCalledTimes(2);
    const load = result.current.loads["anna"];
    expect(load.status === "loaded" && load.data.vods[0].video_id).toBe("v1");
  });

  it("seeds a listing from elsewhere without fetching, even when tracked right after", async () => {
    const { result, rerender } = renderHook(
      ({ logins }: { logins: string[] }) => useChannelFeed(logins),
      { initialProps: { logins: [] as string[] } },
    );
    act(() => result.current.seed(listing("seeded", ["v1"])));
    expect(result.current.loads["seeded"]?.status).toBe("loaded");
    expect(state.getChannelVods).not.toHaveBeenCalled();

    rerender({ logins: ["seeded"] });
    await flush();
    expect(state.getChannelVods).not.toHaveBeenCalled();
    expect(result.current.loads["seeded"]?.status).toBe("loaded");
  });
});

describe("useChannelFeed membership and cleanup", () => {
  it("forgets untracked channels and ignores their late listings", async () => {
    const pendings = new Map<
      string,
      ReturnType<typeof deferred<ChannelVodsResponse>>
    >();
    state.getChannelVods.mockImplementation((login: string) => {
      const pending = deferred<ChannelVodsResponse>();
      pendings.set(login, pending);
      return pending.promise;
    });
    const { result, rerender } = renderHook(
      ({ logins }: { logins: string[] }) => useChannelFeed(logins),
      { initialProps: { logins: ["anna", "bert"] } },
    );
    await flush();
    expect(Object.keys(result.current.loads).sort()).toEqual(["anna", "bert"]);

    rerender({ logins: ["anna"] });
    await flush();
    expect(result.current.loads["bert"]).toBeUndefined();

    pendings.get("bert")?.resolve(listing("bert", ["v1"]));
    pendings.get("anna")?.resolve(listing("anna", ["v1"]));
    await flush();
    expect(result.current.loads["bert"]).toBeUndefined();
    expect(result.current.loads["anna"]?.status).toBe("loaded");
  });

  it("lists the Twitch channels before YouTube's, which may be slow", async () => {
    state.getChannelVods.mockReturnValue(new Promise(() => undefined));
    const youtube = [1, 2, 3].map((n) => `yt:UC${`${n}`.padStart(22, "0")}`);
    renderHook(() => useChannelFeed([...youtube, "user_001", "user_002"]));
    await waitFor(() => expect(state.getChannelVods).toHaveBeenCalledTimes(3));
    expect(state.getChannelVods.mock.calls.map(([login]) => login)).toEqual([
      "user_001",
      "user_002",
      youtube[0],
    ]);
  });

  it("fetches the selected channel first and at most three at once", async () => {
    const pendings = new Map<
      string,
      ReturnType<typeof deferred<ChannelVodsResponse>>
    >();
    state.getChannelVods.mockImplementation((login: string) => {
      const pending = deferred<ChannelVodsResponse>();
      pendings.set(login, pending);
      return pending.promise;
    });
    const calls = () => state.getChannelVods.mock.calls.map(([login]) => login);
    const { result } = renderHook(() =>
      useChannelFeed(["anna", "bert", "cora", "dana"], "dana"),
    );
    await flush();
    expect(calls()).toEqual(["dana", "anna", "bert"]);

    pendings.get("dana")?.resolve(listing("dana", ["v1"]));
    await flush();
    expect(calls()).toEqual(["dana", "anna", "bert", "cora"]);
    expect(result.current.loads["dana"]?.status).toBe("loaded");
    expect(result.current.loads["cora"]).toEqual({ status: "loading" });
  });

  it("never starts a queued listing after unmount", async () => {
    const pendings = new Map<
      string,
      ReturnType<typeof deferred<ChannelVodsResponse>>
    >();
    state.getChannelVods.mockImplementation((login: string) => {
      const pending = deferred<ChannelVodsResponse>();
      pendings.set(login, pending);
      return pending.promise;
    });
    const calls = () => state.getChannelVods.mock.calls.map(([login]) => login);
    const { unmount } = renderHook(() =>
      useChannelFeed(["anna", "bert", "cora", "dana"]),
    );
    await flush();
    expect(calls()).toEqual(["anna", "bert", "cora"]);

    unmount();
    for (const pending of pendings.values()) {
      pending.resolve(listing("x", ["v1"]));
    }
    await flush();
    // Dana was still queued; her listing never starts.
    expect(calls()).toEqual(["anna", "bert", "cora"]);
  });

  it("stops the focus and interval refresh after unmount", async () => {
    vi.useFakeTimers();
    state.getChannelVods.mockResolvedValue(listing("anna", ["v1"]));
    const { unmount } = renderHook(() => useChannelFeed(["anna"]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(11 * 60_000);
    });
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);
  });
});

describe("useJobStatuses", () => {
  it("polls at once, marks jobs the server lost, then watches only the rest", async () => {
    vi.useFakeTimers();
    state.getJobStatuses.mockResolvedValue([
      summary({ job_id: "job_1", state: "running", queue_position: null }),
    ]);
    const { result } = renderHook(() => useJobStatuses(["job_2", "job_1"]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.getJobStatuses).toHaveBeenCalledWith(["job_1", "job_2"]);
    const first = result.current.jobs["job_1"];
    expect(first).not.toBe("missing");
    expect(first && typeof first === "object" && first.state).toBe("running");
    expect(result.current.jobs["job_2"]).toBe("missing");

    // The lost job drops out of the watch list; the running one keeps polling.
    const callsAfterFirst = state.getJobStatuses.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(state.getJobStatuses.mock.calls.length).toBeGreaterThan(
      callsAfterFirst,
    );
    expect(state.getJobStatuses.mock.calls.at(-1)?.[0]).toEqual(["job_1"]);
  });

  it("stops polling when every watched job is done", async () => {
    vi.useFakeTimers();
    state.getJobStatuses.mockResolvedValue([
      summary({ job_id: "job_1", state: "done", candidate_count: 10 }),
    ]);
    const { result } = renderHook(() => useJobStatuses(["job_1"]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const job = result.current.jobs["job_1"];
    expect(job !== "missing" && job?.candidate_count).toBe(10);
    const calls = state.getJobStatuses.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(state.getJobStatuses.mock.calls.length).toBe(calls);
  });

  it("backs off after a polling failure", async () => {
    vi.useFakeTimers();
    state.getJobStatuses.mockRejectedValue(new Error("down"));
    const { result } = renderHook(() => useJobStatuses(["job_1"]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(1);
    expect(result.current.jobs).toEqual({});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(2);

    // The next retry waits twice as long.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3999);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(3);
  });

  it("does not poll with no jobs, remembers a fresh job, and polls when ids arrive", async () => {
    vi.useFakeTimers();
    state.getJobStatuses.mockResolvedValue([
      summary({ job_id: "job_9", state: "queued", queue_position: 2 }),
    ]);
    const { result, rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useJobStatuses(ids),
      { initialProps: { ids: [] as string[] } },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(state.getJobStatuses).not.toHaveBeenCalled();
    expect(result.current.jobs).toEqual({});

    act(() => {
      result.current.remember({
        job_id: "job_9",
        state: "queued",
        progress: null,
        queue_position: 2,
        candidate_count: null,
      });
    });
    expect(result.current.jobs["job_9"]).toMatchObject({
      job_id: "job_9",
      queue_position: 2,
    });
    expect(state.getJobStatuses).not.toHaveBeenCalled();

    rerender({ ids: ["job_9"] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.getJobStatuses).toHaveBeenCalledWith(["job_9"]);
  });

  it("stops polling after unmount", async () => {
    vi.useFakeTimers();
    state.getJobStatuses.mockResolvedValue([
      summary({ job_id: "job_1", state: "running" }),
    ]);
    const { unmount } = renderHook(() => useJobStatuses(["job_1"]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(state.getJobStatuses).toHaveBeenCalledTimes(1);
  });
});
