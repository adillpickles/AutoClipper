// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PREFLIGHT_CHANGED_EVENT } from "@/components/shell/use-preflight-setup";
import { ApiRequestError } from "@/lib/api/errors";
import type {
  ChannelVodsResponse,
  Health,
  JobListResponse,
  PreflightCheck,
  PreflightReport,
  SaveTwitchKeysRequest,
  ToolSetupStatus,
} from "@/lib/api/types";
import { takeLinkFocus } from "@/lib/link-focus";
import {
  FIRST_RUN_STORAGE_KEY,
  ONBOARDING_STORAGE_KEY,
  onboardingDone,
  openOnboarding,
} from "@/lib/onboarding";
import {
  readTrackedChannels,
  setAutoProcess,
  trackChannel,
} from "@/lib/tracked-channels";

import { Onboarding, OnboardingLayer, onboardingSteps } from "./onboarding";
import { downloadPercent } from "./download-line";
import type { OnboardingStepContext } from "./steps";

const IDLE_SETUP: ToolSetupStatus = {
  state: "idle",
  items: [],
  error: null,
  started_at: null,
  updated_at: "2026-12-15T00:00:00Z",
  finished_at: null,
};

function check(name: string, status: PreflightCheck["status"]): PreflightCheck {
  return {
    name,
    label: name,
    status,
    message: `${name} ${status}`,
    fix: status === "ok" ? null : `fix ${name}`,
    source: null,
  };
}

function report(...checks: PreflightCheck[]): PreflightReport {
  return {
    status: checks.some((c) => c.status === "fail") ? "fail" : "ok",
    checks,
  };
}

const READY = report(
  check("ffmpeg", "ok"),
  check("twitch_downloader", "ok"),
  check("twitch_credentials", "fail"),
);

const FRESH = report(
  check("ffmpeg", "fail"),
  check("twitch_downloader", "fail"),
  check("captions", "ok"),
  check("twitch_credentials", "fail"),
);

function channel(login: string, videos = 4): ChannelVodsResponse {
  return {
    channel: {
      broadcaster_id: "1",
      login,
      display_name: login.toUpperCase(),
      profile_image_url: null,
    },
    vods: Array.from({ length: videos }, (_, i) => ({
      video_id: `v${i}`,
      title: `Stream ${i + 1}`,
      created_at: "2026-12-01T00:00:00Z",
      duration_s: 3600,
      thumbnail_url: null,
      url: `https://example.test/${i}`,
      view_count: 1,
      analyzed: false,
      last_job_id: null,
    })),
    truncated: false,
  };
}

const NO_KEYS = new ApiRequestError(503, {
  code: "twitch_credentials_missing",
  message: "Missing keys",
  details: {},
});

const state = vi.hoisted(() => ({
  browserOnly: false,
  jobRunner: "pipeline" as "pipeline" | "mock",
  libraryTotal: 0,
  push: vi.fn<(href: string) => void>(),
  getPreflight: vi.fn<() => Promise<PreflightReport>>(),
  startToolSetup: vi.fn(),
  getToolSetup: vi.fn<() => Promise<ToolSetupStatus>>(),
  getChannelVods: vi.fn<(channel: string) => Promise<ChannelVodsResponse>>(),
  saveTwitchKeys:
    vi.fn<(r: SaveTwitchKeysRequest) => Promise<PreflightReport>>(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.push }),
}));

vi.mock("@/lib/api/mode", () => ({
  isMockMode: () => state.browserOnly,
  isSampleMode: () => false,
}));

vi.mock("@/lib/api/client", async () => ({
  ApiRequestError: (await import("@/lib/api/errors")).ApiRequestError,
  POLL_INTERVAL_MS: 2000,
  isMockMode: () => state.browserOnly,
  getApiClient: () => ({
    getHealth: async () => ({ job_runner: state.jobRunner }) as Health,
    listJobs: async () =>
      ({ items: [], total: state.libraryTotal }) as unknown as JobListResponse,
    getPreflight: state.getPreflight,
    getToolSetup: state.getToolSetup,
    getChannelVods: state.getChannelVods,
    startToolSetup: state.startToolSetup,
    saveTwitchKeys: state.saveTwitchKeys,
  }),
  requestErrorMessage: (error: unknown) =>
    error instanceof ApiRequestError ? error.error.message : "unreachable",
}));

/** The screen that is up. */
function step(): string | undefined {
  return screen.queryByTestId("onboarding")?.dataset.step;
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** Type a channel on "Who do you want to clip?" and add it. */
function addStreamer(name: string) {
  fireEvent.change(screen.getByLabelText("Channel name or link"), {
    target: { value: name },
  });
  click("Add");
}

function saveKeys() {
  fireEvent.change(screen.getByLabelText("Client ID"), {
    target: { value: "  abc123 " },
  });
  fireEvent.change(screen.getByLabelText("Client Secret"), {
    target: { value: "sec456" },
  });
  click("Save and check");
}

/** Without `matchMedia` (jsdom), screens change at once: only the timed ones need a clock. */
async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  takeLinkFocus();
  state.getPreflight.mockResolvedValue(FRESH);
  state.getToolSetup.mockResolvedValue(IDLE_SETUP);
  state.startToolSetup.mockResolvedValue({
    setup: { ...IDLE_SETUP, state: "running" },
    started: true,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  state.browserOnly = false;
  state.jobRunner = "pipeline";
  state.libraryTotal = 0;
  delete document.documentElement.dataset.firstRun;
});

describe("OnboardingLayer", () => {
  it("shows once on a fresh install, and not again after it's skipped", async () => {
    const first = render(<OnboardingLayer />);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    // In a browser nothing was said yet, so it starts with the greeting.
    expect(step()).toBe("greeting");
    click("Skip intro");
    await waitFor(() => expect(step()).toBe("tools"));
    click("Skip setup");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("done");
    first.unmount();

    render(<OnboardingLayer />);
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["intro", "streamer"],
    ["skipped", "twitch"],
  ])(
    "goes on from the setup window's welcome (%s), also after a reload",
    async (seen, afterTools) => {
      window.localStorage.setItem(FIRST_RUN_STORAGE_KEY, seen);
      const first = render(<OnboardingLayer />);
      await waitFor(() => expect(step()).toBe("tools"));
      first.unmount();

      render(<OnboardingLayer />);
      await waitFor(() => expect(step()).toBe("tools"));
      fireEvent.click(await screen.findByRole("button", { name: "Later" }));
      expect(step()).toBe(afterTools);

      // Over for good: the note isn't needed any more.
      click("Skip setup");
      expect(window.localStorage.getItem(FIRST_RUN_STORAGE_KEY)).toBeNull();
      expect(onboardingDone()).toBe(true);
    },
  );

  it("is left with Escape, which is remembered too", async () => {
    render(<OnboardingLayer />);
    await screen.findByRole("dialog");
    // Let the dialog's effects (its Escape listener) attach before pressing the key.
    await act(async () => {});
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onboardingDone()).toBe(true);
  });

  it.each([
    ["the library already has analyses", () => (state.libraryTotal = 3)],
    ["the server runs mock jobs", () => (state.jobRunner = "mock")],
    [
      "the browser answers itself (mock mode)",
      () => (state.browserOnly = true),
    ],
  ])("doesn't open by itself when %s", async (_why, arrange) => {
    arrange();
    render(<OnboardingLayer />);
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uncovers Home as soon as it knows, and stops covering it for someone with a library", async () => {
    document.documentElement.dataset.firstRun = "";
    state.libraryTotal = 3;
    render(<OnboardingLayer />);
    await waitFor(() =>
      expect(document.documentElement.dataset.firstRun).toBeUndefined(),
    );
    expect(onboardingDone()).toBe(true);
  });

  it("uncovers Home when it opens over it", async () => {
    document.documentElement.dataset.firstRun = "";
    render(<OnboardingLayer />);
    await screen.findByRole("dialog");
    expect(document.documentElement.dataset.firstRun).toBeUndefined();
  });

  it("plays from the greeting when Settings asks, even after it was closed", async () => {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "done");
    const changed = vi.fn();
    window.addEventListener(PREFLIGHT_CHANGED_EVENT, changed);
    render(<OnboardingLayer />);
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();

    act(() => openOnboarding());
    expect(step()).toBe("greeting");
    click("Skip intro");
    await waitFor(() => expect(step()).toBe("tools"));
    // Asked for again while it's open: from the start.
    act(() => openOnboarding());
    expect(step()).toBe("greeting");

    fireEvent.keyDown(window, { key: "Escape" });
    // The top bar checks the tools and keys again.
    expect(changed).toHaveBeenCalledTimes(1);
    window.removeEventListener(PREFLIGHT_CHANGED_EVENT, changed);
  });

  it("has the page check its setup again while the window still fades out", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "done");
    const changed = vi.fn();
    window.addEventListener(PREFLIGHT_CHANGED_EVENT, changed);
    render(<OnboardingLayer />);
    await act(async () => {});
    act(() => openOnboarding());

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
    window.removeEventListener(PREFLIGHT_CHANGED_EVENT, changed);
  });
});

describe("Onboarding", () => {
  it("says hi, welcomes, and moves on by itself", async () => {
    vi.useFakeTimers();
    render(<Onboarding onClose={() => {}} />);
    await wait(600);
    expect(screen.getByRole("status").textContent).toBe("Hi.");
    await wait(2300);
    expect(screen.getByRole("status").textContent).toBe(
      "Welcome to AutoClipper.",
    );
    await wait(3000);
    expect(step()).toBe("tools");
  });

  it("starts the tools with one click and goes on to a YouTube streamer and their page", async () => {
    state.getChannelVods.mockResolvedValue(channel("streamer"));
    const onClose = vi.fn();
    const { unmount } = render(<Onboarding onClose={onClose} seen="intro" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Get the tools" }),
    );
    expect(state.startToolSetup).toHaveBeenCalledTimes(1);

    // The download goes on at the bottom while the next question is up.
    expect(step()).toBe("streamer");
    expect(await screen.findByText(/^Downloading the tools: /)).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByLabelText("Channel name or link"),
    );

    addStreamer("@streamer");
    expect(
      await screen.findByRole("heading", { name: "STREAMER" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "streamer",
    ]);

    vi.useFakeTimers();
    click("Continue");
    expect(screen.getByRole("heading", { name: "That's it." })).toBeTruthy();
    // Their page gets ready behind it.
    expect(state.push).toHaveBeenCalledWith("/channels?channel=streamer");
    expect(onboardingDone()).toBe(true);
    await wait(2000);
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    await wait(1);
    expect(takeLinkFocus()).toBe(false);
  });

  it("asks for the Twitch keys only when a streamer needs them, then shows that streamer", async () => {
    state.getPreflight.mockResolvedValue(READY);
    state.getChannelVods
      .mockRejectedValueOnce(NO_KEYS)
      .mockResolvedValue(channel("someone"));
    state.saveTwitchKeys.mockResolvedValue(
      report(check("ffmpeg", "ok"), check("twitch_credentials", "ok")),
    );
    render(<Onboarding onClose={() => {}} seen="intro" />);
    // The tools are there already: straight to the question.
    await waitFor(() => expect(step()).toBe("streamer"));

    addStreamer("someone");
    expect(
      await screen.findByRole("heading", { name: "Connect Twitch" }),
    ).toBeTruthy();
    saveKeys();
    expect(
      await screen.findByRole("heading", { name: "SOMEONE" }),
    ).toBeTruthy();
    expect(state.saveTwitchKeys).toHaveBeenCalledWith({
      client_id: "abc123",
      client_secret: "sec456",
    });

    // Not them after all: their channel isn't kept.
    click("Someone else");
    expect(readTrackedChannels()).toEqual([]);
    expect(screen.getByLabelText("Channel name or link")).toBeTruthy();
  });

  it("keeps what was typed when going back from the Twitch keys, and can skip them", async () => {
    state.getPreflight.mockResolvedValue(READY);
    state.getChannelVods.mockRejectedValue(NO_KEYS);
    render(<Onboarding onClose={() => {}} seen="intro" />);
    await waitFor(() => expect(step()).toBe("streamer"));
    addStreamer("someone");
    await waitFor(() => expect(step()).toBe("twitch"));
    click("Back");
    const field = screen.getByLabelText<HTMLInputElement>(
      "Channel name or link",
    );
    expect(field.value).toBe("someone");
    // Without keys there's no point in asking again by itself.
    expect(state.getChannelVods).toHaveBeenCalledTimes(1);

    click("Add");
    await waitFor(() => expect(step()).toBe("twitch"));
    click("Skip");
    expect(step()).toBe("done");
  });

  it("shows Twitch's answer when it refuses the keys, and keeps the form", async () => {
    state.getPreflight.mockResolvedValue(READY);
    state.saveTwitchKeys.mockRejectedValue(
      new ApiRequestError(422, {
        code: "twitch_keys_rejected",
        message: "Twitch didn't accept these keys.",
        details: { reason: "rejected" },
      }),
    );
    render(<Onboarding onClose={() => {}} seen="skipped" />);
    await waitFor(() => expect(step()).toBe("twitch"));
    saveKeys();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Twitch didn't accept these keys.",
    );
    expect(step()).toBe("twitch");
  });

  it("opens the page behind it once \"That's it.\" stands still, or when it's closed before", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.useFakeTimers();
    for (const closedAfter of [null, 300]) {
      state.push.mockClear();
      const { unmount } = render(
        <Onboarding onClose={vi.fn()} seen="skipped" />,
      );
      await wait(50);
      click("Later");
      await wait(300);
      click("Skip");
      await wait(300);
      expect(step()).toBe("done");
      await wait(closedAfter ?? 900);
      expect(state.push).not.toHaveBeenCalled();
      if (closedAfter) unmount();
      else await wait(200);
      expect(state.push).toHaveBeenCalledTimes(1);
      unmount();
      expect(state.push).toHaveBeenCalledTimes(1);
    }
    vi.unstubAllGlobals();
  });

  it("draws a streamer's pictures once while the tools step stands still, for nobody to see", async () => {
    vi.useFakeTimers();
    const { container } = render(<Onboarding onClose={vi.fn()} seen="intro" />);
    const hidden = () =>
      (container.ownerDocument.querySelector("[inert] img") ?? null) !== null;
    await wait(1500);
    expect(step()).toBe("tools");
    expect(hidden()).toBe(false);
    await wait(500);
    expect(hidden()).toBe(true);
    expect(screen.queryAllByRole("img")).toHaveLength(0);
    await wait(1000);
    expect(hidden()).toBe(false);
  });

  it("asks someone who skipped the intro for the essentials only, both skippable", async () => {
    const onClose = vi.fn();
    const { unmount } = render(<Onboarding onClose={onClose} seen="skipped" />);
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    expect(step()).toBe("twitch");
    vi.useFakeTimers();
    click("Skip");
    expect(step()).toBe("done");
    expect(state.push).toHaveBeenCalledWith("/");
    await wait(2100);
    expect(onClose).toHaveBeenCalledTimes(1);
    // No streamer: Home, ready for a link once the window has gone. Asked any earlier, the
    // dialog would take the focus back.
    expect(takeLinkFocus()).toBe(false);
    unmount();
    await wait(1);
    expect(takeLinkFocus()).toBe(true);
  });

  it("goes back to the tools while they're still missing, and not once they're there", async () => {
    const first = render(<Onboarding onClose={() => {}} seen="intro" />);
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    click("Back");
    expect(step()).toBe("tools");
    // The heading takes the focus, so a screen reader starts there.
    expect(document.activeElement?.textContent).toBe("First, a few free tools");
    first.unmount();

    state.getPreflight.mockResolvedValue(READY);
    render(<Onboarding onClose={() => {}} seen="intro" />);
    await waitFor(() => expect(step()).toBe("streamer"));
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("skips the tools after a reload while they're downloading", async () => {
    state.getToolSetup.mockResolvedValue({ ...IDLE_SETUP, state: "running" });
    render(<Onboarding onClose={() => {}} seen="intro" />);
    await waitFor(() => expect(step()).toBe("streamer"));
  });

  it("says why the tools didn't download and tries again, without holding anyone up", async () => {
    state.startToolSetup.mockRejectedValue(
      new ApiRequestError(500, {
        code: "internal_error",
        message: "Couldn't reach GitHub.",
        details: null,
      }),
    );
    render(<Onboarding onClose={() => {}} seen="intro" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Get the tools" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Couldn't reach GitHub.",
    );
    expect(step()).toBe("streamer");
    click("Try again");
    expect(state.startToolSetup).toHaveBeenCalledTimes(2);
    await screen.findByRole("alert");
    click("Skip");
    expect(step()).toBe("done");
  });

  it.each([
    ["the checks fail", () => Promise.reject(new Error("down"))],
    ["the checks never answer", () => new Promise<PreflightReport>(() => {})],
  ])("has a way on when %s", async (_why, answer) => {
    vi.useFakeTimers();
    state.getPreflight.mockImplementation(answer);
    render(<Onboarding onClose={() => {}} seen="intro" />);
    await wait(3100);
    click("Continue");
    expect(step()).toBe("streamer");
  });

  it("says how to fix a tool someone set up themselves", async () => {
    state.getPreflight.mockResolvedValue(
      report(
        {
          ...check("ffmpeg", "fail"),
          source: "config",
          fix: "Update AUTOCLIPPER_FFMPEG_PATH in .env.",
        },
        check("twitch_downloader", "ok"),
      ),
    );
    render(<Onboarding onClose={() => {}} seen="intro" />);
    expect(
      await screen.findByText("Update AUTOCLIPPER_FFMPEG_PATH in .env."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Get the tools" })).toBeNull();
    click("Continue");
    expect(step()).toBe("streamer");
  });

  it("says when a streamer has nothing to clip yet, or can't be found", async () => {
    state.getPreflight.mockResolvedValue(READY);
    state.getChannelVods
      .mockRejectedValueOnce(
        new ApiRequestError(404, {
          code: "channel_not_found",
          message: "No channel with that name.",
          details: null,
        }),
      )
      .mockResolvedValue(channel("quiet", 0));
    render(<Onboarding onClose={() => {}} seen="intro" />);
    await waitFor(() => expect(step()).toBe("streamer"));
    addStreamer("nobody");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "No channel with that name.",
    );
    addStreamer("quiet");
    expect(await screen.findByText(/No streams to clip yet/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
  });

  it("calls a YouTube channel's list videos, a Twitch one's streams", async () => {
    const youtube = (videos: number): ChannelVodsResponse => {
      const found = channel("talks", videos);
      return {
        ...found,
        channel: {
          ...found.channel,
          platform: "youtube",
          broadcaster_id: "UCAuUUnT6oDeKwE6v1NGQxug",
        },
      };
    };
    state.getPreflight.mockResolvedValue(READY);
    for (const [name, found, text] of [
      ["shroud", channel("shroud"), "Their latest streams, ready"],
      ["youtube.com/@talks", youtube(4), "Their latest videos, ready"],
      ["youtube.com/@talks", youtube(0), "No videos to clip yet"],
    ] as const) {
      window.localStorage.clear();
      state.getChannelVods.mockResolvedValue(found);
      const { unmount } = render(
        <Onboarding onClose={() => {}} seen="intro" />,
      );
      await waitFor(() => expect(step()).toBe("streamer"));
      addStreamer(name);
      expect(await screen.findByText(new RegExp(text))).toBeTruthy();
      unmount();
    }
  });

  it.each([
    "youtube.com/@talks",
    "youtube.com/channel/UCAuUUnT6oDeKwE6v1NGQxug",
  ])(
    "leaves a channel that was followed before alone when it's someone else (%s)",
    async (typed) => {
      const info = {
        ...channel("talks").channel,
        platform: "youtube" as const,
        broadcaster_id: "UCAuUUnT6oDeKwE6v1NGQxug",
      };
      trackChannel(info);
      setAutoProcess("yt:UCAuUUnT6oDeKwE6v1NGQxug", true);
      const before = readTrackedChannels();
      expect(before[0]?.auto_process).toBeTruthy();
      state.getPreflight.mockResolvedValue(READY);
      state.getChannelVods.mockResolvedValue({
        ...channel("talks"),
        channel: info,
      });
      render(<Onboarding onClose={() => {}} seen="intro" />);
      await waitFor(() => expect(step()).toBe("streamer"));
      addStreamer(typed);
      expect(await screen.findByText(/Their latest videos/)).toBeTruthy();
      click("Someone else");
      expect(readTrackedChannels()).toMatchObject(
        before.map(({ login, auto_process }) => ({ login, auto_process })),
      );
    },
  );

  it("promises a download only when there is one to start", async () => {
    vi.useFakeTimers();
    try {
      let answer: (report: PreflightReport) => void = () => {};
      state.getPreflight.mockReturnValue(
        new Promise((resolve) => (answer = resolve)),
      );
      render(<Onboarding onClose={() => {}} seen="intro" />);
      // The checks take their time: the step shows without knowing.
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(screen.getByRole("button", { name: "Continue" })).toBeTruthy();
      expect(screen.queryByText(/They download/)).toBeNull();
      await act(async () => answer(FRESH));
      expect(screen.getByText(/They download while you carry on/)).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Get the tools" }),
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts optional steps before the end", async () => {
    function ExtraStep({ next, titleId }: OnboardingStepContext) {
      return (
        <div>
          <h2 id={titleId}>Extra step</h2>
          <button type="button" onClick={next}>
            Skip extra
          </button>
        </div>
      );
    }
    const extra = [{ id: "extra", Component: ExtraStep }];
    expect(onboardingSteps(false, extra).map((each) => each.id)).toEqual([
      "tools",
      "streamer",
      "extra",
      "done",
    ]);
    // Empty by default: no optional steps ship yet.
    expect(onboardingSteps(true).map((each) => each.id)).toEqual([
      "tools",
      "twitch",
      "done",
    ]);

    state.getPreflight.mockResolvedValue(READY);
    render(<Onboarding onClose={() => {}} seen="intro" extra={extra} />);
    await waitFor(() => expect(step()).toBe("streamer"));
    click("Skip");
    expect(screen.getByRole("dialog").getAttribute("aria-labelledby")).toBe(
      screen.getByRole("heading", { name: "Extra step" }).id,
    );
    click("Skip extra");
    expect(step()).toBe("done");
  });
});

describe("downloadPercent", () => {
  const item = (stage: string, fraction: number | null) => ({
    tool: "ffmpeg" as const,
    label: "FFmpeg",
    stage,
    message: "",
    bytes_downloaded: null,
    bytes_total: null,
    fraction,
    error: null,
  });
  it("counts every tool the same and never goes back while one is unpacked", () => {
    expect(downloadPercent([])).toBe(0);
    expect(
      downloadPercent([item("downloading", 0.5), item("queued", null)]),
    ).toBe(25);
    expect(
      downloadPercent([item("extracting", null), item("queued", null)]),
    ).toBe(50);
    expect(downloadPercent([item("done", 1), item("skipped", null)])).toBe(100);
  });
});
