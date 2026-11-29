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
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChannelsView } from "@/components/channels/channels-view";
import {
  CHANNEL_REFRESH_MS,
  FOCUS_REFRESH_MIN_MS,
} from "@/components/channels/use-channel-feed";
import { ApiRequestError } from "@/lib/api/client";
import type {
  ChannelVod,
  ChannelVodsResponse,
  Job,
  JobSummary,
  ProfileSettings,
} from "@/lib/api/types";
import {
  markVodsSeen,
  readTrackedChannels,
  trackChannel,
} from "@/lib/tracked-channels";

const state = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  searchParams: new URLSearchParams(),
  getChannelVods: vi.fn(),
  getJobStatuses: vi.fn(),
  createJob: vi.fn(),
  getProfiles: vi.fn(),
  getHealth: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.push, replace: state.replace }),
  useSearchParams: () => state.searchParams,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: { href: string; children: ReactNode } & Record<string, unknown>) => {
    // `scroll` is a Link option, not an anchor attribute.
    const rest = { ...props };
    delete rest.scroll;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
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
      createJob: state.createJob,
      getProfiles: state.getProfiles,
      getHealth: state.getHealth,
    }),
  };
});

function vod(id: string, overrides: Partial<ChannelVod> = {}): ChannelVod {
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
    ...overrides,
  };
}

function listing(
  login: string,
  vods: ChannelVod[],
  displayName = login,
): ChannelVodsResponse {
  return {
    channel: {
      broadcaster_id: `b_${login}`,
      login,
      display_name: displayName,
      profile_image_url: null,
    },
    vods,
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

function job(overrides: Partial<Job>): Job {
  return {
    job_id: "job_new",
    video_id: "1",
    video_path: null,
    state: "queued",
    progress: null,
    warnings: [],
    error: null,
    created_at: "2026-11-28T12:00:00Z",
    started_at: null,
    updated_at: "2026-11-28T12:00:00Z",
    finished_at: null,
    queue_position: 1,
    ...overrides,
  };
}

const PROFILES: ProfileSettings = {
  default_profile_id: "clips_highlights",
  profiles: [
    {
      profile_id: "clips_highlights",
      name: "Clips + highlights",
      builtin: true,
      outputs: { clips: true, highlights: true },
      layout: "stacked",
      caption_style: "classic",
      captions: true,
      clip_length: "auto",
    },
  ],
};

const MIXED = listing(
  "user_001",
  [
    vod("1", { title: "Fresh stream" }),
    vod("2", { title: "Running stream", active_job_id: "job_run" }),
    vod("3", { title: "Queued stream", active_job_id: "job_queue" }),
    vod("4", {
      title: "Done stream",
      analyzed: true,
      last_job_id: "job_done",
    }),
    vod("5", { title: "Old stream" }),
  ],
  "User_001",
);

function track(login: string, displayName = login) {
  trackChannel({ login, display_name: displayName, profile_image_url: null });
}

function tile(title: string): HTMLElement {
  const article = screen.getByText(title).closest("article");
  if (!article) throw new Error(`No tile for ${title}`);
  return article;
}

describe("ChannelsView", () => {
  beforeEach(() => {
    window.localStorage.clear();
    state.searchParams = new URLSearchParams();
    state.getJobStatuses.mockResolvedValue([]);
    state.getProfiles.mockResolvedValue(PROFILES);
    state.getHealth.mockResolvedValue({
      status: "ok",
      schema_version: "1.2",
      job_runner: "mock",
      captions_available: true,
      caption_styles: ["classic"],
      layouts: ["stacked"],
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("asks for a first channel with a centered field and a Track button", async () => {
    render(<ChannelsView />);
    const field = await screen.findByLabelText("Channel name or link");
    expect(field).toBeTruthy();
    expect(screen.getByRole("button", { name: "Track" })).toBeTruthy();
    expect(
      screen.queryByRole("navigation", { name: "Tracked channels" }),
    ).toBeNull();
    expect(state.getChannelVods).not.toHaveBeenCalled();
  });

  it("checks the text before looking a channel up", async () => {
    render(<ChannelsView />);
    fireEvent.change(await screen.findByLabelText("Channel name or link"), {
      target: { value: "https://www.twitch.tv/videos/123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    expect(screen.getByRole("alert").textContent).toMatch(/VOD link/);
    expect(state.getChannelVods).not.toHaveBeenCalled();
  });

  it("shows a failed lookup under the field and tracks nothing", async () => {
    state.getChannelVods.mockRejectedValue(
      new ApiRequestError(404, {
        code: "channel_not_found",
        message: "No Twitch channel with that name was found.",
        details: null,
      }),
    );
    render(<ChannelsView />);
    fireEvent.change(await screen.findByLabelText("Channel name or link"), {
      target: { value: "unknown_channel" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "No Twitch channel with that name was found.",
    );
    expect(readTrackedChannels()).toEqual([]);
    expect(state.push).not.toHaveBeenCalled();
  });

  it("tracks a channel it found and opens it without listing it twice", async () => {
    state.getChannelVods.mockResolvedValue(MIXED);
    render(<ChannelsView />);
    fireEvent.change(await screen.findByLabelText("Channel name or link"), {
      target: { value: "twitch.tv/User_001" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith("/channels?channel=user_001", {
        scroll: false,
      }),
    );
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "user_001",
    ]);
    // The first listing marks every VOD as seen, so none of them is new.
    expect(readTrackedChannels()[0].seen_vod_ids).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(await screen.findByText("Fresh stream")).toBeTruthy();
    expect(screen.queryByText("New")).toBeNull();
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);
  });

  it("tracks a channel from a ?channel= link", async () => {
    state.searchParams = new URLSearchParams("channel=User_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    render(<ChannelsView />);
    await waitFor(() =>
      expect(state.replace).toHaveBeenCalledWith("/channels?channel=user_001", {
        scroll: false,
      }),
    );
    expect(readTrackedChannels()[0].login).toBe("user_001");
  });

  it("shows one row per channel with View all and at most six VODs", async () => {
    track("user_001", "User_001");
    track("other", "Other");
    state.getChannelVods.mockImplementation(async (login: string) =>
      login === "user_001"
        ? listing(
            "user_001",
            Array.from({ length: 8 }, (_, i) => vod(`u${i}`)),
            "User_001",
          )
        : listing("other", [], "Other"),
    );
    render(<ChannelsView />);

    const bar = await screen.findByRole("navigation", {
      name: "Tracked channels",
    });
    expect(
      within(bar)
        .getByRole("link", { name: "All" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(within(bar).getByRole("link", { name: "User_001" })).toBeTruthy();
    expect(
      within(bar).getByRole("button", { name: "Track a channel" }),
    ).toBeTruthy();

    const row = await screen.findByRole("list", {
      name: "User_001's newest VODs",
    });
    expect(within(row).getAllByRole("article")).toHaveLength(6);
    expect(
      screen
        .getByRole("link", { name: "View all from User_001" })
        .getAttribute("href"),
    ).toBe("/channels?channel=user_001");
    expect(screen.getByText("No past broadcasts yet.")).toBeTruthy();
  });

  it("shows analyzed, running, queued and new tiles in a channel's grid", async () => {
    track("user_001", "User_001");
    markVodsSeen("user_001", ["2", "3", "4", "5"]);
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.getJobStatuses.mockResolvedValue([
      summary({
        job_id: "job_run",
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
      }),
      summary({ job_id: "job_queue", state: "queued", queue_position: 2 }),
    ]);
    render(<ChannelsView />);

    const grid = await screen.findByRole("list", { name: "User_001's VODs" });
    expect(within(grid).getAllByRole("article")).toHaveLength(5);
    await waitFor(() =>
      expect(state.getJobStatuses).toHaveBeenCalledWith([
        "job_queue",
        "job_run",
      ]),
    );

    const fresh = tile("Fresh stream");
    expect(within(fresh).getByText("New")).toBeTruthy();
    expect(within(fresh).getByRole("link").getAttribute("href")).toBe(
      "/new?vod=1",
    );

    const done = tile("Done stream");
    expect(within(done).getByRole("img", { name: "Analyzed" })).toBeTruthy();
    expect(within(done).getByRole("link").getAttribute("href")).toBe(
      "/jobs/job_done/results",
    );

    const running = tile("Running stream");
    expect(
      (await within(running).findByRole("progressbar")).getAttribute(
        "aria-valuetext",
      ),
    ).toBe("56% · ~4 min left");
    expect(within(running).getByRole("link").getAttribute("href")).toBe(
      "/jobs/job_run",
    );

    expect(
      await within(tile("Queued stream")).findByText("Queued · 2nd in line"),
    ).toBeTruthy();
    expect(within(tile("Old stream")).queryByText("New")).toBeNull();
    expect(screen.getByText("5 past broadcasts")).toBeTruthy();
  });

  it("shows a checkbox only in select mode, and only on VODs that can be queued", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.getJobStatuses.mockResolvedValue([
      summary({ job_id: "job_run", state: "running" }),
      summary({ job_id: "job_queue", state: "queued" }),
    ]);
    render(<ChannelsView />);

    await screen.findByText("Fresh stream");
    await waitFor(() => expect(state.getJobStatuses).toHaveBeenCalled());
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
      "Select Fresh stream",
      "Select Old stream",
    ]);
    // Nothing selected yet: no floating bar.
    expect(screen.queryByRole("region", { name: "Selected VODs" })).toBeNull();

    // In select mode the tile toggles its checkbox instead of opening.
    fireEvent.click(
      within(tile("Fresh stream")).getByRole("button", {
        name: /Fresh stream/,
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Old stream" }),
    );
    const bar = screen.getByRole("region", { name: "Selected VODs" });
    expect(bar.textContent).toContain("2 selected");

    fireEvent.click(within(bar).getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("region", { name: "Selected VODs" })).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Select" })).toBeTruthy();
  });

  it("queues the selected VODs with the default profile and shows their progress", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.createJob.mockImplementation(
      async ({ vod: url }: { vod: string }) => {
        const id = url.split("/").pop() ?? "";
        return {
          job: job({
            job_id: `job_${id}`,
            video_id: id,
            queue_position: Number(id),
          }),
          created: true,
        };
      },
    );
    state.getJobStatuses.mockImplementation(async (ids: string[]) =>
      ids
        .filter((id) => id === "job_1" || id === "job_5")
        .map((id) =>
          summary({
            job_id: id,
            state: "queued",
            queue_position: id === "job_1" ? 1 : 2,
          }),
        ),
    );
    render(<ChannelsView />);

    await screen.findByText("Fresh stream");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Old stream" }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Fresh stream" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));

    await waitFor(() => expect(state.createJob).toHaveBeenCalledTimes(2));
    // Display order, with the default profile's options.
    expect(state.createJob.mock.calls.map(([request]) => request)).toEqual([
      {
        vod: "https://www.twitch.tv/videos/1",
        outputs: { clips: true, highlights: true },
        clip_length: "auto",
        captions: true,
        layout: "stacked",
        caption_style: "classic",
      },
      {
        vod: "https://www.twitch.tv/videos/5",
        outputs: { clips: true, highlights: true },
        clip_length: "auto",
        captions: true,
        layout: "stacked",
        caption_style: "classic",
      },
    ]);
    await waitFor(() =>
      expect(screen.queryAllByRole("checkbox")).toHaveLength(0),
    );
    expect(
      await within(tile("Fresh stream")).findByText("Queued · 1st in line"),
    ).toBeTruthy();
    expect(
      within(tile("Old stream")).getByRole("link").getAttribute("href"),
    ).toBe("/jobs/job_5");
  });

  it("keeps the VODs that couldn't be queued selected", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.createJob
      .mockResolvedValueOnce({ job: job({ job_id: "job_1" }), created: true })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<ChannelsView />);

    await screen.findByText("Fresh stream");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Fresh stream" }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Old stream" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Couldn't queue 1 VOD/,
    );
    expect(
      screen.getByRole("region", { name: "Selected VODs" }).textContent,
    ).toContain("1 selected");
    expect(
      (
        screen.getByRole("checkbox", {
          name: "Select Old stream",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
  });

  it("explains missing Twitch credentials once", async () => {
    track("user_001");
    track("other");
    state.getChannelVods.mockRejectedValue(
      new ApiRequestError(503, {
        code: "twitch_credentials_missing",
        message: "Twitch API credentials aren't configured on this server.",
        details: { missing: ["TWITCH_CLIENT_ID"] },
      }),
    );
    render(<ChannelsView />);
    expect(
      await screen.findByRole("heading", { name: "Twitch credentials needed" }),
    ).toBeTruthy();
    expect(
      screen.getByText(/Missing in \.env: TWITCH_CLIENT_ID\./),
    ).toBeTruthy();
    expect(
      screen.getAllByRole("heading", { name: "Twitch credentials needed" }),
    ).toHaveLength(1);
  });

  it("shows a channel without VODs", async () => {
    track("empty_channel", "Empty_Channel");
    state.searchParams = new URLSearchParams("channel=empty_channel");
    state.getChannelVods.mockResolvedValue(
      listing("empty_channel", [], "Empty_Channel"),
    );
    render(<ChannelsView />);
    expect(
      await screen.findByRole("heading", { name: "No past broadcasts yet" }),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Select" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("untracks a channel with its ✕ and goes back to All", async () => {
    track("user_001", "User_001");
    track("other", "Other");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login, [], login),
    );
    render(<ChannelsView />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Untrack User_001" }),
    );
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);
    expect(state.replace).toHaveBeenCalledWith("/channels", { scroll: false });
  });

  it("lists the channels again on focus and every ten minutes while visible", async () => {
    track("user_001");
    state.getChannelVods.mockResolvedValue(listing("user_001", [vod("1")]));
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const intervals: Array<() => void> = [];
    const realSetInterval = window.setInterval.bind(window);
    vi.spyOn(window, "setInterval").mockImplementation(((
      handler: () => void,
      timeout?: number,
    ) => {
      if (timeout === CHANNEL_REFRESH_MS / 10) {
        intervals.push(handler);
        return 0;
      }
      return realSetInterval(handler, timeout);
    }) as typeof window.setInterval);

    render(<ChannelsView />);
    await screen.findByText("Stream 1");
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);

    // A focus right after the listing doesn't list again.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);

    now += FOCUS_REFRESH_MIN_MS;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(state.getChannelVods).toHaveBeenCalledTimes(2);

    now += CHANNEL_REFRESH_MS;
    act(() => {
      for (const tick of intervals) tick();
    });
    expect(state.getChannelVods).toHaveBeenCalledTimes(3);
    await screen.findByText("Stream 1");
  });
});
