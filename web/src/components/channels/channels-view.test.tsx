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
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChannelsView } from "@/components/channels/channels-view";
import {
  claimVod,
  QUEUE_LEDGER_KEY,
  readLedger,
  resetLedgerCache,
  settleVod,
} from "@/components/channels/queue-ledger";
import { resetFinishedJobs } from "@/components/channels/use-finished-jobs";
import {
  CHANNEL_REFRESH_MS,
  FOCUS_REFRESH_MIN_MS,
} from "@/components/channels/use-channel-feed";
import { ApiRequestError } from "@/lib/api/client";
import {
  TWITCH_CREDENTIALS_DOCS_URL,
  TWITCH_CREDENTIALS_MESSAGE,
} from "@/lib/api/errors";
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
  setAutoProcess,
  trackChannel,
  TRACKED_CHANNELS_KEY,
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
  listJobs: vi.fn(),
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
      listJobs: state.listJobs,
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

const YOUTUBE_KEY = "yt:UCMockVideos000000000000";

const YOUTUBE: ChannelVodsResponse = {
  channel: {
    platform: "youtube",
    broadcaster_id: "UCMockVideos000000000000",
    login: "mockvideos",
    display_name: "Mock Videos",
    profile_image_url: null,
  },
  vods: [
    vod("yt-MockStream1", {
      title: "Synthetic live stream",
      created_at_estimated: true,
      was_live: true,
    }),
    vod("yt-MockVideo01", {
      title: "Synthetic video",
      created_at: null,
      created_at_estimated: false,
      was_live: false,
    }),
  ],
  truncated: false,
};

function track(login: string, displayName = login) {
  trackChannel({ login, display_name: displayName, profile_image_url: null });
}

function tile(title: string): HTMLElement {
  const article = screen.getByText(title).closest("article");
  if (!article) throw new Error(`No tile for ${title}`);
  return article;
}

/** Let pending lookups and listings answer. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function lookupsOf(login: string): number {
  return state.getChannelVods.mock.calls.filter(
    ([channel]) => String(channel).toLowerCase() === login,
  ).length;
}

describe("ChannelsView", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetLedgerCache();
    resetFinishedJobs();
    state.searchParams = new URLSearchParams();
    state.getJobStatuses.mockResolvedValue([]);
    state.listJobs.mockResolvedValue({
      items: [],
      total: 0,
      limit: 10,
      offset: 0,
      has_more: false,
      next_cursor: null,
    });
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
    window.sessionStorage.clear();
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

  it("tracks a channel from a link that asks to, and drops the flag from the URL", async () => {
    state.searchParams = new URLSearchParams("channel=User_001&track=1");
    state.getChannelVods.mockResolvedValue(MIXED);
    render(<ChannelsView />);
    // The flag goes at once, so the URL left in the history never tracks again.
    await waitFor(() =>
      expect(state.replace).toHaveBeenCalledWith("/channels?channel=User_001", {
        scroll: false,
      }),
    );
    await waitFor(() =>
      expect(state.replace).toHaveBeenCalledWith("/channels?channel=user_001", {
        scroll: false,
      }),
    );
    expect(readTrackedChannels()[0].login).toBe("user_001");
  });

  it("keeps tracking after the flag leaves the URL", async () => {
    let answer: (data: ChannelVodsResponse) => void = () => undefined;
    state.getChannelVods.mockImplementation(
      () =>
        new Promise<ChannelVodsResponse>((resolve) => {
          answer = resolve;
        }),
    );
    state.searchParams = new URLSearchParams("channel=user_001&track=1");
    const { rerender } = render(<ChannelsView />);
    await waitFor(() => expect(state.getChannelVods).toHaveBeenCalledTimes(1));
    // The flag is dropped while the lookup is still out.
    state.searchParams = new URLSearchParams("channel=user_001");
    rerender(<ChannelsView />);
    await act(async () => {
      answer(MIXED);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
        "user_001",
      ]),
    );
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);
  });

  it("offers a ?channel= without the flag in the field and tracks nothing", async () => {
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    render(<ChannelsView />);
    const field = (await screen.findByLabelText(
      "Channel name or link",
    )) as HTMLInputElement;
    expect(field.value).toBe("user_001");
    await settle();
    expect(state.getChannelVods).not.toHaveBeenCalled();
    expect(readTrackedChannels()).toEqual([]);
  });

  it("shows one section per channel with View all and at most twelve VODs", async () => {
    track("user_001", "User_001");
    track("other", "Other");
    state.getChannelVods.mockImplementation(async (login: string) =>
      login === "user_001"
        ? listing(
            "user_001",
            Array.from({ length: 14 }, (_, i) => vod(`u${i}`)),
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
    // A phone's swipe row (jsdom has no media queries): twelve, then "View all 14".
    expect(within(row).getAllByRole("article")).toHaveLength(12);
    const viewAll = screen.getByRole("link", {
      name: "View all from User_001",
    });
    expect(viewAll.getAttribute("href")).toBe("/channels?channel=user_001");
    expect(viewAll.textContent).toBe("View all 14");
    // The channel's name opens it too.
    expect(
      within(screen.getByRole("heading", { level: 2, name: "User_001" }))
        .getByRole("link")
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
      summary({ job_id: "job_done", state: "done", result_available: true }),
    ]);
    render(<ChannelsView />);

    const grid = await screen.findByRole("list", { name: "User_001's VODs" });
    expect(within(grid).getAllByRole("article")).toHaveLength(5);
    // The finished job is asked once too, for its clip count.
    await waitFor(() =>
      expect(state.getJobStatuses).toHaveBeenCalledWith([
        "job_done",
        "job_queue",
        "job_run",
      ]),
    );

    const fresh = tile("Fresh stream");
    expect(within(fresh).getByText("New")).toBeTruthy();
    expect(within(fresh).getByRole("link").getAttribute("href")).toBe(
      "/new?vod=1",
    );
    expect(
      within(fresh).getByRole("button", { name: "Process Fresh stream" }),
    ).toBeTruthy();

    const done = tile("Done stream");
    expect(within(done).getByRole("img", { name: "Processed" })).toBeTruthy();
    expect(within(done).getByRole("link").getAttribute("href")).toBe(
      "/jobs/job_done/results",
    );
    expect(within(done).queryByRole("button")).toBeNull();

    const running = tile("Running stream");
    expect(
      (await within(running).findByRole("progressbar")).getAttribute(
        "aria-valuetext",
      ),
    ).toBe("56% · ~4 min left");
    expect(within(running).getByRole("link").getAttribute("href")).toBe(
      "/jobs/job_run/results",
    );

    expect(
      await within(tile("Queued stream")).findByText("Queued · 2nd in line"),
    ).toBeTruthy();
    expect(within(tile("Old stream")).queryByText("New")).toBeNull();

    // The header: the name, and what's processed and in progress, opening the Library on it.
    expect(
      screen.getByRole("heading", { level: 1, name: "User_001" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "1 processed" }).getAttribute("href"),
    ).toBe("/library?state=done&channel=user_001");
    expect(
      screen.getByRole("link", { name: "2 in progress" }).getAttribute("href"),
    ).toBe("/library?channel=user_001");
    expect(screen.getByText("1 new")).toBeTruthy();
  });

  it("shows a finished job's clip count", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.getJobStatuses.mockImplementation(async (ids: string[]) =>
      ids.includes("job_done")
        ? [
            summary({
              job_id: "job_done",
              state: "done",
              result_available: true,
              candidate_count: 10,
            }),
          ]
        : [],
    );
    render(<ChannelsView />);
    expect(
      await within(
        await screen.findByText("Done stream").then(() => tile("Done stream")),
      ).findByText(/· 10 clips$/),
    ).toBeTruthy();
  });

  it("opens the Library's finished job of an analyzed VOD the listing names none for", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(
      listing(
        "user_001",
        [
          vod("7", { title: "Found stream", analyzed: true }),
          vod("8", { title: "Outside stream", analyzed: true }),
        ],
        "User_001",
      ),
    );
    state.listJobs.mockImplementation(async ({ q }: { q: string }) => ({
      items:
        q === "7"
          ? [
              summary({
                job_id: "job_found",
                video_id: "7",
                state: "done",
                result_available: true,
              }),
            ]
          : [],
      total: q === "7" ? 1 : 0,
      limit: 10,
      offset: 0,
      has_more: false,
      next_cursor: null,
    }));
    render(<ChannelsView />);
    await screen.findByText("Found stream");
    await waitFor(() =>
      expect(
        within(tile("Found stream")).getByRole("link").getAttribute("href"),
      ).toBe("/jobs/job_found/results"),
    );
    // Analyzed outside the app (no job): its setup page, which offers its results.
    expect(
      within(tile("Outside stream")).getByRole("link").getAttribute("href"),
    ).toBe("/new?vod=8");
    expect(state.listJobs).toHaveBeenCalledWith({ q: "7", limit: 10 });
  });

  it("processes a VOD with one click and opens its job from then on", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.createJob.mockResolvedValue({
      job: job({ job_id: "job_1", video_id: "1", queue_position: 3 }),
      created: true,
    });
    state.getJobStatuses.mockImplementation(async (ids: string[]) =>
      ids.includes("job_1")
        ? [summary({ job_id: "job_1", state: "queued", queue_position: 3 })]
        : [],
    );
    render(<ChannelsView />);
    await screen.findByText("Fresh stream");
    fireEvent.click(
      screen.getByRole("button", { name: "Process Fresh stream" }),
    );
    await waitFor(() =>
      expect(
        within(tile("Fresh stream")).getByRole("link").getAttribute("href"),
      ).toBe("/jobs/job_1/results"),
    );
    expect(state.createJob).toHaveBeenCalledTimes(1);
    expect(state.createJob.mock.calls[0][0]).toMatchObject({
      vod: "https://www.twitch.tv/videos/1",
      outputs: { clips: true, highlights: true },
    });
    expect(
      within(tile("Fresh stream")).getByText("Queued · 3rd in line"),
    ).toBeTruthy();
    expect(
      within(tile("Fresh stream")).queryByRole("button", {
        name: "Process Fresh stream",
      }),
    ).toBeNull();
    // Remembered for every tab and the auto checker.
    expect(readLedger()["1"]).toMatchObject({
      job_id: "job_1",
      channel: "user_001",
      by: "manual",
    });
  });

  it("sends the profile's caption colours with a queued VOD only to a server that renders them", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.getProfiles.mockResolvedValue({
      ...PROFILES,
      profiles: PROFILES.profiles.map((profile) => ({
        ...profile,
        caption_options: {
          text_color: "#00ff00",
          stroke_color: null,
          highlight_color: "#ffff00",
          placement: "top",
        },
      })),
    });
    state.createJob.mockImplementation(
      async ({ vod: url }: { vod: string }) => {
        const id = url.split("/").pop() ?? "";
        return {
          job: job({ job_id: `job_${id}`, video_id: id }),
          created: true,
        };
      },
    );
    const health = {
      status: "ok",
      schema_version: "1.2",
      job_runner: "mock",
      captions_available: true,
      caption_styles: ["classic"],
      layouts: ["stacked"],
    };
    // A server that renders them.
    state.getHealth.mockResolvedValue({ ...health, caption_options: true });
    render(<ChannelsView />);
    await screen.findByText("Fresh stream");
    fireEvent.click(
      screen.getByRole("button", { name: "Process Fresh stream" }),
    );
    await waitFor(() => expect(state.createJob).toHaveBeenCalledTimes(1));
    expect(state.createJob.mock.calls[0][0].caption_options).toEqual({
      text_color: "#00FF00",
      stroke_color: null,
      highlight_color: "#FFFF00",
      placement: "top",
    });

    // A server from before caption options: the field isn't sent at all.
    state.getHealth.mockResolvedValue(health);
    fireEvent.click(screen.getByRole("button", { name: "Process Old stream" }));
    await waitFor(() => expect(state.createJob).toHaveBeenCalledTimes(2));
    expect("caption_options" in state.createJob.mock.calls[1][0]).toBe(false);
  });

  it("says how many Process all queues and that they run in turn, then queues each once", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.getJobStatuses.mockImplementation(async (ids: string[]) =>
      ids.map((id) =>
        summary({
          job_id: id,
          state:
            id === "job_run"
              ? "running"
              : id === "job_done"
                ? "done"
                : "queued",
        }),
      ),
    );
    state.createJob.mockImplementation(
      async ({ vod: url }: { vod: string }) => {
        const id = url.split("/").pop() ?? "";
        return {
          job: job({ job_id: `job_${id}`, video_id: id }),
          created: true,
        };
      },
    );
    render(<ChannelsView />);
    await screen.findByText("Fresh stream");

    // Two of the five aren't processed or on their way.
    fireEvent.click(await screen.findByRole("button", { name: /Process all/ }));
    const dialog = await screen.findByRole("dialog", { name: "Process all" });
    expect(dialog.textContent).toContain("Process 2 VODs?");
    expect(dialog.textContent).toContain("run one after another");
    expect(dialog.textContent).toContain("Clips + highlights");
    expect(state.createJob).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Process 2" }));

    await waitFor(() => expect(state.createJob).toHaveBeenCalledTimes(2));
    expect(state.createJob.mock.calls.map(([request]) => request.vod)).toEqual([
      "https://www.twitch.tv/videos/1",
      "https://www.twitch.tv/videos/5",
    ]);
    // Nothing left: a second press queues nothing.
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: /Process all/ })
          .getAttribute("aria-disabled"),
      ).toBe("true"),
    );
    fireEvent.click(screen.getByRole("button", { name: /Process all/ }));
    expect(screen.queryByRole("dialog", { name: "Process all" })).toBeNull();
    expect(state.createJob).toHaveBeenCalledTimes(2);
  });

  it("turns auto-processing on from the newest VOD listed and says when it runs", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(
      listing(
        "user_001",
        [
          vod("2", { created_at: "2026-11-29T18:00:00Z" }),
          vod("1", { created_at: "2026-11-20T18:00:00Z" }),
        ],
        "User_001",
      ),
    );
    render(<ChannelsView />);
    const toggle = await screen.findByRole("switch", {
      name: "Auto-process new VODs",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(
      document.getElementById(toggle.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toBe("Runs while AutoClipper is open");
    fireEvent.click(toggle);
    expect(readTrackedChannels()[0].auto_process?.after).toBe(
      "2026-11-29T18:00:00Z",
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(readTrackedChannels()[0].auto_process).toBeNull();
    // Nothing was queued by turning it on.
    expect(state.createJob).not.toHaveBeenCalled();
  });

  it("shows the auto-process switch while the VODs load or can't be listed", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockImplementation(() => new Promise(() => {}));
    const view = render(<ChannelsView />);
    // Still loading: there, but it can't be turned on without the newest VOD to start from.
    const waiting = (await screen.findByRole("switch", {
      name: "Auto-process new VODs",
    })) as HTMLButtonElement;
    expect(waiting.disabled).toBe(true);
    expect(
      document.getElementById(waiting.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toBe("Can be turned on once the VODs are listed");
    expect(screen.queryByRole("button", { name: /Process all/ })).toBeNull();
    view.unmount();

    // On, with a listing that failed: it can still be turned off.
    setAutoProcess("user_001", true, "2026-11-29T18:00:00Z");
    state.getChannelVods.mockRejectedValue(
      new ApiRequestError(502, {
        code: "upstream_unavailable",
        message: "Twitch didn't answer.",
        details: null,
      }),
    );
    render(<ChannelsView />);
    await screen.findByText("Twitch didn't answer.", { exact: false });
    const on = screen.getByRole("switch", {
      name: "Auto-process new VODs",
    }) as HTMLButtonElement;
    expect(on.disabled).toBe(false);
    expect(on.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(on);
    expect(readTrackedChannels()[0].auto_process).toBeNull();
  });

  it("says auto-processing is paused when this browser can't save its queue", async () => {
    track("user_001", "User_001");
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.startsWith(QUEUE_LEDGER_KEY)) {
        throw new DOMException("Full", "QuotaExceededError");
      }
      setItem.call(this, key, value);
    });
    resetLedgerCache();
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    render(<ChannelsView />);
    const toggle = await screen.findByRole("switch", {
      name: "Auto-process new VODs",
    });
    expect(
      document.getElementById(toggle.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toBe("Paused: this browser can't save its queue");
  });

  it("shows a job another tab or the auto checker queued", async () => {
    track("user_001", "User_001");
    claimVod("1", "user_001", "auto");
    settleVod("1", "job_auto");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(MIXED);
    state.getJobStatuses.mockImplementation(async (ids: string[]) =>
      ids.includes("job_auto")
        ? [summary({ job_id: "job_auto", state: "queued", queue_position: 1 })]
        : [],
    );
    render(<ChannelsView />);
    expect(
      await within(
        await screen
          .findByText("Fresh stream")
          .then(() => tile("Fresh stream")),
      ).findByText("Queued · 1st in line"),
    ).toBeTruthy();
    expect(
      within(tile("Fresh stream")).getByRole("link").getAttribute("href"),
    ).toBe("/jobs/job_auto/results");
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

    // In select mode a click anywhere on the tile toggles its checkbox instead of opening,
    // and the checkbox is the tile's only control.
    const fresh = tile("Fresh stream");
    expect(within(fresh).queryByRole("link")).toBeNull();
    expect(within(fresh).queryByRole("button")).toBeNull();
    const layer = fresh.parentElement?.querySelector(
      '[data-testid="vod-select-layer"]',
    );
    if (!layer) throw new Error("No click layer");
    fireEvent.click(layer);
    expect(
      (
        screen.getByRole("checkbox", {
          name: "Select Fresh stream",
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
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
    ).toBe("/jobs/job_5/results");
  });

  it("leaves out only the options the server rejects, and says so", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(
      listing("user_001", [vod("1"), vod("5")], "User_001"),
    );
    state.getHealth.mockResolvedValue({
      status: "ok",
      schema_version: "1.2",
      job_runner: "mock",
      captions_available: true,
      caption_styles: ["classic"],
      layouts: ["center_crop", "stacked"],
    });
    state.createJob
      .mockRejectedValueOnce(
        new ApiRequestError(422, {
          code: "invalid_request",
          message: "The request is invalid: layout isn't available.",
          details: { fields: ["layout"] },
        }),
      )
      .mockImplementation(async ({ vod: url }: { vod: string }) => {
        const id = url.split("/").pop() ?? "";
        return {
          job: job({ job_id: `job_${id}`, video_id: id }),
          created: true,
        };
      });
    state.getJobStatuses.mockImplementation(async (ids: string[]) =>
      ids.map((id) => summary({ job_id: id, state: "queued" })),
    );
    render(<ChannelsView />);

    await screen.findByText("Stream 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 1" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 5" }));
    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));

    await waitFor(() => expect(state.createJob).toHaveBeenCalledTimes(3));
    const kept = {
      outputs: { clips: true, highlights: true },
      clip_length: "auto",
      captions: true,
      caption_style: "classic",
    };
    expect(state.createJob.mock.calls.map(([request]) => request)).toEqual([
      { vod: "https://www.twitch.tv/videos/1", ...kept, layout: "stacked" },
      // The rejected layout is left out, for the next VOD too; the rest is kept.
      { vod: "https://www.twitch.tv/videos/1", ...kept },
      { vod: "https://www.twitch.tv/videos/5", ...kept },
    ]);
    expect(
      (
        await screen.findByText(
          "Queued with the server's default layout: it doesn't offer the default profile's.",
        )
      ).getAttribute("role"),
    ).toBe("status");
    await waitFor(() =>
      expect(screen.queryAllByRole("checkbox")).toHaveLength(0),
    );
    // Both jobs are watched from the first status check: the batch is set once.
    await waitFor(() =>
      expect(state.getJobStatuses).toHaveBeenCalledWith(["job_1", "job_5"]),
    );
    expect(
      state.getJobStatuses.mock.calls.some(
        ([ids]) => ids.length === 1 && ids[0] === "job_1",
      ),
    ).toBe(false);
  });

  it("fails a VOD whose invalid_request names no profile option", async () => {
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(
      listing("user_001", [vod("1")], "User_001"),
    );
    state.createJob.mockRejectedValue(
      new ApiRequestError(422, {
        code: "invalid_request",
        message: "The request is invalid: vod is required.",
        details: { fields: ["vod"] },
      }),
    );
    render(<ChannelsView />);
    await screen.findByText("Stream 1");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Stream 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Analyze" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The request is invalid: vod is required.",
    );
    expect(state.createJob).toHaveBeenCalledTimes(1);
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

  it("explains missing Twitch credentials once, in plain words with the docs link", async () => {
    track("user_001");
    track("other");
    state.getChannelVods.mockRejectedValue(
      new ApiRequestError(503, {
        code: "twitch_credentials_missing",
        message:
          "Twitch API credentials aren't configured on this server. Set TWITCH_CLIENT_ID in .env.",
        details: { missing: ["TWITCH_CLIENT_ID"] },
      }),
    );
    render(<ChannelsView />);
    expect(
      await screen.findByRole("heading", { name: "Twitch credentials needed" }),
    ).toBeTruthy();
    expect(
      screen.getAllByRole("heading", { name: "Twitch credentials needed" }),
    ).toHaveLength(1);
    // The message names no settings; the (i) does.
    expect(screen.getByText(TWITCH_CREDENTIALS_MESSAGE)).toBeTruthy();
    expect(screen.queryByText(/TWITCH_CLIENT_ID/)).toBeNull();
    expect(
      screen
        .getByRole("link", { name: /How to set them up/ })
        .getAttribute("href"),
    ).toBe(TWITCH_CREDENTIALS_DOCS_URL);
    fireEvent.click(
      screen.getByRole("button", { name: "Which settings are missing" }),
    );
    expect(
      (
        await screen.findByRole("dialog", {
          name: "Which settings are missing",
        })
      ).textContent,
    ).toMatch(/TWITCH_CLIENT_ID/);
  });

  it("tracks a YouTube channel under its ID and shows its videos without the auto switch", async () => {
    state.getChannelVods.mockResolvedValue(YOUTUBE);
    const { unmount } = render(<ChannelsView />);
    fireEvent.change(await screen.findByLabelText("Channel name or link"), {
      target: { value: "@MockVideos" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith(
        `/channels?channel=${encodeURIComponent(YOUTUBE_KEY)}`,
        { scroll: false },
      ),
    );
    expect(state.getChannelVods).toHaveBeenCalledWith("@MockVideos", 20);
    unmount();

    state.searchParams = new URLSearchParams({ channel: YOUTUBE_KEY });
    render(<ChannelsView />);
    await screen.findByText("Synthetic live stream");
    expect(within(tile("Synthetic live stream")).getByText(/ago/).textContent)
      // Only roughly known dates never read as exact ones.
      .toMatch(/^\d+ \w+ ago · Live stream$/);
    expect(tile("Synthetic video").textContent).not.toMatch(/Live stream|ago/);
    expect(
      screen
        .getByRole("link", { name: /Open on YouTube/ })
        .getAttribute("href"),
    ).toBe("https://www.youtube.com/channel/UCMockVideos000000000000/videos");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Mock Videos on YouTube" }),
    ).toBeTruthy();
    // Its videos were remembered under the whole key, colon and all.
    expect(readTrackedChannels()[0]).toMatchObject({
      login: YOUTUBE_KEY,
      seen_vod_ids: ["yt-MockStream1", "yt-MockVideo01"],
    });
  });

  it("marks a video found later as new and then as seen", async () => {
    trackChannel(YOUTUBE.channel);
    markVodsSeen(YOUTUBE_KEY, ["yt-MockVideo01"]);
    state.getChannelVods.mockResolvedValue(YOUTUBE);
    render(<ChannelsView />);
    await screen.findByText("Synthetic live stream");
    expect(within(tile("Synthetic live stream")).getByText("New")).toBeTruthy();
    expect(within(tile("Synthetic video")).queryByText("New")).toBeNull();
    await waitFor(() =>
      expect(readTrackedChannels()[0].seen_vod_ids).toContain("yt-MockStream1"),
    );
  });

  it("keeps YouTube channels on the page without Twitch keys", async () => {
    track("user_001");
    trackChannel(YOUTUBE.channel);
    state.getChannelVods.mockImplementation(async (channel: string) => {
      if (channel === YOUTUBE_KEY) return YOUTUBE;
      throw new ApiRequestError(503, {
        code: "twitch_credentials_missing",
        message: "Set the keys.",
        details: { missing: ["TWITCH_CLIENT_ID"] },
      });
    });
    const { unmount } = render(<ChannelsView />);
    await screen.findByText("Synthetic live stream");
    expect(
      await screen.findByRole("heading", { name: "Twitch credentials needed" }),
    ).toBeTruthy();
    // Trying Twitch again leaves the YouTube list as it is.
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Synthetic live stream")).toBeTruthy();
    await settle();
    expect(lookupsOf(YOUTUBE_KEY.toLowerCase())).toBe(1);
    expect(lookupsOf("user_001")).toBe(2);
    unmount();

    // On its own page the YouTube channel has nothing to do with the keys.
    state.searchParams = new URLSearchParams({ channel: YOUTUBE_KEY });
    render(<ChannelsView />);
    await screen.findByText("Synthetic live stream");
    await settle();
    expect(
      screen.queryByRole("heading", { name: "Twitch credentials needed" }),
    ).toBeNull();
  });

  it("shows a YouTube failure on its channel only", async () => {
    track("user_001", "User_001");
    trackChannel(YOUTUBE.channel);
    state.getChannelVods.mockImplementation(async (channel: string) => {
      if (channel === "user_001") return MIXED;
      throw new ApiRequestError(502, {
        code: "upstream_unavailable",
        message: "YouTube couldn't be reached.",
        details: null,
      });
    });
    render(<ChannelsView />);
    await screen.findByText("Fresh stream");
    expect(
      await screen.findByText(/YouTube couldn't be reached\./),
    ).toBeTruthy();
  });

  it("keeps a Twitch and a YouTube failure on their own channels", async () => {
    track("user_001");
    trackChannel(YOUTUBE.channel);
    state.getChannelVods.mockImplementation(async (channel: string) => {
      throw new ApiRequestError(502, {
        code: "upstream_unavailable",
        message:
          channel === "user_001" ? "Twitch is down." : "YouTube is down.",
        details: null,
      });
    });
    render(<ChannelsView />);
    expect(await screen.findByText(/Twitch is down\./)).toBeTruthy();
    expect(await screen.findByText(/YouTube is down\./)).toBeTruthy();
    expect(screen.queryByText(/Couldn't load your channels/)).toBeNull();
  });

  it("opens a YouTube channel that's already tracked, also with a full list", async () => {
    trackChannel(YOUTUBE.channel);
    for (let i = 1; i < 12; i += 1) track(`user_${i}`);
    state.getChannelVods.mockResolvedValue(YOUTUBE);
    state.searchParams = new URLSearchParams("channel=@mockvideos&track=1");
    render(<ChannelsView />);
    await waitFor(() =>
      expect(state.replace).toHaveBeenCalledWith(
        `/channels?channel=${encodeURIComponent(YOUTUBE_KEY)}`,
        { scroll: false },
      ),
    );
    expect(readTrackedChannels()).toHaveLength(12);
  });

  it("explains missing credentials under the track field too", async () => {
    state.getChannelVods.mockRejectedValue(
      new ApiRequestError(503, {
        code: "twitch_credentials_missing",
        message: "Set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in .env.",
        details: { missing: ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"] },
      }),
    );
    render(<ChannelsView />);
    fireEvent.change(await screen.findByLabelText("Channel name or link"), {
      target: { value: "no_credentials" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      TWITCH_CREDENTIALS_MESSAGE,
    );
    expect(
      screen.getByRole("link", { name: /How to set them up/ }),
    ).toBeTruthy();
  });

  it("shows a channel without VODs", async () => {
    track("empty_channel", "Empty_Channel");
    state.searchParams = new URLSearchParams("channel=empty_channel");
    state.getChannelVods.mockResolvedValue(
      listing("empty_channel", [], "Empty_Channel"),
    );
    render(<ChannelsView />);
    expect(
      await screen.findByRole("heading", {
        name: "Empty_Channel has no past broadcasts yet.",
      }),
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
    let trackedWhenLeaving: string[] = [];
    state.replace.mockImplementation(() => {
      trackedWhenLeaving = readTrackedChannels().map((entry) => entry.login);
    });
    render(<ChannelsView />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Untrack User_001" }),
    );
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);
    // It leaves the channel's page before untracking it.
    expect(state.replace).toHaveBeenCalledWith("/channels", { scroll: false });
    expect(trackedWhenLeaving).toEqual(["user_001", "other"]);
  });

  it("doesn't track a channel again under the ?channel= it was untracked from", async () => {
    track("user_001", "User_001");
    track("other", "Other");
    // The URL keeps `?channel=user_001` (the navigation hasn't landed).
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login.toLowerCase(), [vod(`${login}-1`)], login),
    );
    const { rerender } = render(<ChannelsView />);
    await screen.findByRole("list", { name: "user_001's VODs" });
    const before = lookupsOf("user_001");

    fireEvent.click(screen.getByRole("button", { name: "Untrack user_001" }));
    rerender(<ChannelsView />);
    await settle();

    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);
    expect(lookupsOf("user_001")).toBe(before);
    expect(
      screen.getByRole("link", { name: "View all from other" }),
    ).toBeTruthy();
  });

  it("offers the field filled in, without tracking, on Back to an untracked channel", async () => {
    track("user_001", "User_001");
    track("other", "Other");
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login.toLowerCase(), [vod(`${login}-1`)], login),
    );
    const { rerender } = render(<ChannelsView />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Untrack User_001" }),
    );
    const before = lookupsOf("user_001");

    // Back to `/channels?channel=user_001`.
    state.searchParams = new URLSearchParams("channel=user_001");
    rerender(<ChannelsView />);
    await settle();

    const field = screen.getByLabelText(
      "Channel name or link",
    ) as HTMLInputElement;
    expect(field.value).toBe("user_001");
    expect(screen.getByRole("button", { name: "Track" })).toBeTruthy();
    expect(lookupsOf("user_001")).toBe(before);
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);

    // Tracking it again is one click.
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    await waitFor(() =>
      expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
        "other",
        "user_001",
      ]),
    );
  });

  it("doesn't track a channel again when another tab untracks it", async () => {
    track("user_001", "User_001");
    track("other", "Other");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login.toLowerCase(), [vod(`${login}-1`)], login),
    );
    render(<ChannelsView />);
    await screen.findByRole("list", { name: "user_001's VODs" });
    const before = lookupsOf("user_001");

    // Another tab writes the list without user_001.
    const others = readTrackedChannels().filter(
      (entry) => entry.login !== "user_001",
    );
    act(() => {
      window.localStorage.setItem(TRACKED_CHANNELS_KEY, JSON.stringify(others));
      window.dispatchEvent(
        new StorageEvent("storage", { key: TRACKED_CHANNELS_KEY }),
      );
    });
    await settle();

    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);
    expect(lookupsOf("user_001")).toBe(before);
    expect(
      (screen.getByLabelText("Channel name or link") as HTMLInputElement).value,
    ).toBe("user_001");
  });

  it("doesn't track on Back to a channel another tab untracked (#286)", async () => {
    track("user_001", "User_001");
    track("other", "Other");
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login.toLowerCase(), [vod(`${login}-1`)], login),
    );
    // This tab shows "All".
    const { rerender } = render(<ChannelsView />);
    await screen.findByRole("link", { name: "View all from User_001" });
    const before = lookupsOf("user_001");

    // Another tab untracks user_001.
    const others = readTrackedChannels().filter(
      (entry) => entry.login !== "user_001",
    );
    act(() => {
      window.localStorage.setItem(TRACKED_CHANNELS_KEY, JSON.stringify(others));
      window.dispatchEvent(
        new StorageEvent("storage", { key: TRACKED_CHANNELS_KEY }),
      );
    });
    await settle();

    // Back to `/channels?channel=user_001`, a URL this tab made while browsing.
    state.searchParams = new URLSearchParams("channel=user_001");
    rerender(<ChannelsView />);
    await settle();

    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);
    expect(lookupsOf("user_001")).toBe(before);
    expect(
      (screen.getByLabelText("Channel name or link") as HTMLInputElement).value,
    ).toBe("user_001");
    // "All" isn't showing, so it isn't marked.
    const all = screen.getByRole("link", { name: "All" });
    expect(all.getAttribute("aria-current")).toBeNull();
    expect(all.querySelector(".outline-accent")).toBeNull();
  });

  it("keeps the field on the channel typed after a failed automatic lookup", async () => {
    state.getChannelVods.mockImplementation(async (login: string) => {
      if (login === "unknown_channel") {
        throw new ApiRequestError(404, {
          code: "channel_not_found",
          message: "No Twitch channel with that name was found.",
          details: null,
        });
      }
      return listing(login.toLowerCase(), [vod(`${login}-1`)], login);
    });
    state.searchParams = new URLSearchParams("channel=unknown_channel&track=1");
    const { rerender } = render(<ChannelsView />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /No Twitch channel/,
    );
    state.searchParams = new URLSearchParams("channel=unknown_channel");
    rerender(<ChannelsView />);

    const field = screen.getByLabelText(
      "Channel name or link",
    ) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "other" } });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    await waitFor(() =>
      expect(state.replace).toHaveBeenCalledWith("/channels?channel=other", {
        scroll: false,
      }),
    );
    // The URL hasn't moved on yet: the field mustn't jump back to the link's channel.
    expect(
      (screen.getByLabelText("Channel name or link") as HTMLInputElement).value,
    ).not.toBe("unknown_channel");
  });

  it("marks VODs a refresh finds as new for a channel tracked in this tab", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    state.getChannelVods.mockResolvedValue(
      listing("user_001", [vod("2"), vod("1")], "User_001"),
    );
    render(<ChannelsView />);
    fireEvent.change(await screen.findByLabelText("Channel name or link"), {
      target: { value: "user_001" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    await screen.findByText("Stream 2");
    expect(screen.queryByText("New")).toBeNull();

    // A later listing in this visit has a VOD that wasn't there.
    state.getChannelVods.mockResolvedValue(
      listing("user_001", [vod("3"), vod("2"), vod("1")], "User_001"),
    );
    now += FOCUS_REFRESH_MIN_MS;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const fresh = await screen.findByText("Stream 3");
    expect(within(tile("Stream 3")).getByText("New")).toBeTruthy();
    expect(within(tile("Stream 2")).queryByText("New")).toBeNull();
    expect(fresh).toBeTruthy();
  });

  it("keeps a tile's screen-reader state inside its cut-off title", async () => {
    const long = `${"A very long stream title that runs on and on ".repeat(6)}end`;
    track("user_001", "User_001");
    state.searchParams = new URLSearchParams("channel=user_001");
    state.getChannelVods.mockResolvedValue(
      listing(
        "user_001",
        [vod("9", { title: long, analyzed: true, last_job_id: "job_done" })],
        "User_001",
      ),
    );
    render(<ChannelsView />);
    const state_ = await screen.findByText(", processed");
    // Its positioned box is inside the truncated link, which clips it: placed at the end of
    // the full title, it ran far past the tile and widened the page sideways.
    const box = state_.parentElement as HTMLElement;
    expect(box.className).toMatch(/\brelative\b/);
    const link = box.closest("a") as HTMLElement;
    expect(link.className).toMatch(/\btruncate\b/);
    expect(link.textContent).toContain(long);
  });

  it("drops a lookup that answers after the page moved on", async () => {
    let answer: (data: ChannelVodsResponse) => void = () => undefined;
    state.getChannelVods.mockImplementation(
      () =>
        new Promise<ChannelVodsResponse>((resolve) => {
          answer = resolve;
        }),
    );
    state.searchParams = new URLSearchParams("channel=user_001&track=1");
    const { unmount } = render(<ChannelsView />);
    await waitFor(() => expect(state.getChannelVods).toHaveBeenCalled());
    unmount();
    await act(async () => {
      answer(MIXED);
      await Promise.resolve();
    });
    expect(readTrackedChannels()).toEqual([]);
  });

  it("marks only the VODs on screen as seen and keeps the marks for this tab", async () => {
    track("user_001", "User_001");
    markVodsSeen("user_001", ["u13"]);
    state.getChannelVods.mockResolvedValue(
      listing(
        "user_001",
        Array.from({ length: 14 }, (_, i) => vod(`u${i}`)),
        "User_001",
      ),
    );
    const { unmount } = render(<ChannelsView />);
    const row = await screen.findByRole("list", {
      name: "User_001's newest VODs",
    });
    expect(within(row).getAllByText("New")).toHaveLength(12);
    expect(screen.getByText("13 new")).toBeTruthy();
    expect(screen.getByRole("link", { name: "User_001, 13 new" })).toBeTruthy();
    // The row shows twelve; the thirteenth, never shown, stays unseen.
    await waitFor(() =>
      expect(readTrackedChannels()[0].seen_vod_ids).toEqual([
        ...Array.from({ length: 12 }, (_, i) => `u${i}`),
        "u13",
      ]),
    );

    // Opening a VOD and coming back (the page mounts again) keeps the marks.
    unmount();
    render(<ChannelsView />);
    const again = await screen.findByRole("list", {
      name: "User_001's newest VODs",
    });
    expect(within(again).getAllByText("New")).toHaveLength(12);
  });

  it("shows one notice when no channel could be listed", async () => {
    track("user_001");
    track("other");
    state.getChannelVods.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<ChannelsView />);
    const notice = await screen.findByRole("alert");
    expect(notice.textContent).toContain("Couldn't load your channels");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText(/Couldn't load user_001/)).toBeNull();

    state.getChannelVods.mockResolvedValue(listing("user_001", []));
    fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("lists at most three channels at once, the selected one first", async () => {
    for (const login of ["a_1", "b_2", "c_3", "d_4", "e_5"]) track(login);
    state.searchParams = new URLSearchParams("channel=e_5");
    const answers = new Map<string, () => void>();
    state.getChannelVods.mockImplementation(
      (login: string) =>
        new Promise<ChannelVodsResponse>((resolve) => {
          answers.set(login, () => resolve(listing(login, [])));
        }),
    );
    render(<ChannelsView />);
    await waitFor(() => expect(state.getChannelVods).toHaveBeenCalledTimes(3));
    expect(state.getChannelVods.mock.calls.map(([login]) => login)).toEqual([
      "e_5",
      "a_1",
      "b_2",
    ]);
    await act(async () => {
      answers.get("e_5")?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(state.getChannelVods).toHaveBeenCalledTimes(4));
    expect(state.getChannelVods.mock.calls[3][0]).toBe("c_3");
  });

  it("lists every channel when effects run twice (StrictMode)", async () => {
    const logins = ["a_1", "b_2", "c_3", "d_4", "e_5"];
    for (const login of logins) track(login);
    state.getChannelVods.mockImplementation(async (login: string) =>
      listing(login, [vod(`${login}-1`)]),
    );
    render(
      <StrictMode>
        <ChannelsView />
      </StrictMode>,
    );
    for (const login of logins) {
      expect(
        await screen.findByRole("list", { name: `${login}'s newest VODs` }),
      ).toBeTruthy();
    }
  });

  it("starts no queued listing after the page is gone", async () => {
    for (const login of ["a_1", "b_2", "c_3", "d_4"]) track(login);
    const answers: Array<() => void> = [];
    state.getChannelVods.mockImplementation(
      (login: string) =>
        new Promise<ChannelVodsResponse>((resolve) => {
          answers.push(() => resolve(listing(login, [])));
        }),
    );
    const { unmount } = render(<ChannelsView />);
    await waitFor(() => expect(state.getChannelVods).toHaveBeenCalledTimes(3));
    unmount();
    await act(async () => {
      for (const answer of answers) answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(state.getChannelVods).toHaveBeenCalledTimes(3);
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
    // Queued behind the focus refresh if that one is still answering.
    await waitFor(() => expect(state.getChannelVods).toHaveBeenCalledTimes(3));
    await screen.findByText("Stream 1");
  });
});
