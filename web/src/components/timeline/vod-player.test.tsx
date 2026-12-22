// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { createRef, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VodPlayer, type VodPlayerHandle } from "./vod-player";
import type { PreviewSource } from "./use-preview-media";

interface FakePlayer {
  element: HTMLElement;
  options: Record<string, unknown>;
  seek: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  time: number;
  fire: (event: string, params?: unknown) => void;
}

// Twitch's script is never loaded in tests: a fake player stands in for it
// (the same stand-in `stream-timeline.test.tsx` uses through the real timeline).
const twitch = vi.hoisted(() => ({
  load: vi.fn(),
  players: [] as FakePlayer[],
}));

vi.mock("@/components/timeline/twitch-embed", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadTwitchEmbed: twitch.load,
}));

class FakeTwitchPlayer implements FakePlayer {
  static READY = "ready";
  static PLAY = "play";
  static PLAYING = "playing";
  static PAUSE = "pause";
  static ENDED = "ended";
  static SEEK = "seek";
  listeners = new Map<string, (params?: unknown) => void>();
  time = 0;
  seek = vi.fn((t: number) => {
    this.time = t;
  });
  play = vi.fn();
  pause = vi.fn();
  constructor(
    public element: HTMLElement,
    public options: Record<string, unknown>,
  ) {
    twitch.players.push(this);
  }
  addEventListener(event: string, callback: (params?: unknown) => void) {
    this.listeners.set(event, callback);
  }
  fire(event: string, params?: unknown) {
    act(() => {
      this.listeners.get(event)?.(params);
    });
  }
  getCurrentTime() {
    return this.time;
  }
  isPaused() {
    return true;
  }
}

type PlayerProps = ComponentProps<typeof VodPlayer>;

const WHOLE: PreviewSource = {
  candidateId: "c1",
  url: "/whole.mp4",
  startS: 0,
  endS: 360,
};
const SEGMENT: PreviewSource = {
  candidateId: "seg1",
  url: "/seg.mp4",
  startS: 100,
  endS: 170,
};

/** A render whose imperative handle and callbacks the test can drive and inspect. */
function setup(initial: Partial<PlayerProps> = {}) {
  const ref = createRef<VodPlayerHandle | null>();
  const onTime = vi.fn();
  const onPlayingChange = vi.fn();
  const onTwitchStatus = vi.fn();
  const onSourceError = vi.fn();
  const onTogglePlay = vi.fn();
  const onRetry = vi.fn();
  const defaults: PlayerProps = {
    mode: { kind: "file", note: null },
    sources: [WHOLE],
    timeS: 60,
    momentId: "c1",
    momentsWithVideo: 1,
    momentCount: 1,
    playing: false,
    muted: false,
    onTime,
    onPlayingChange,
    onTwitchStatus,
    onSourceError,
    onTogglePlay,
    onRetry,
  };
  const tree = (overrides: Partial<PlayerProps> = {}) => (
    <VodPlayer {...defaults} {...initial} {...overrides} ref={ref} />
  );
  const view = render(tree());
  return {
    ...view,
    ref,
    onTime,
    onPlayingChange,
    onTwitchStatus,
    onSourceError,
    onTogglePlay,
    onRetry,
    rerenderWith: (overrides: Partial<PlayerProps> = {}) =>
      view.rerender(tree(overrides)),
  };
}

const video = () => screen.getByTestId("vod-player-video") as HTMLVideoElement;

/** A video element jsdom can seek: loaded, and `seeking` while `state` says so. */
function seekable(element: HTMLElement, state = { seeking: false }) {
  Object.defineProperty(element, "readyState", { get: () => 4 });
  Object.defineProperty(element, "seeking", { get: () => state.seeking });
  return state;
}

/** Let pending promises (the Twitch embed load) and their renders settle. */
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  twitch.players.length = 0;
  twitch.load.mockReset();
  twitch.load.mockResolvedValue(FakeTwitchPlayer);
  // jsdom has no media playback.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
    Promise.resolve(),
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("file previews", () => {
  it("plays the covering file, seeks to the very start and end of the VOD, and toggles on click", () => {
    const { ref, onTogglePlay } = setup({ muted: true });
    const element = video();
    expect(element.getAttribute("src")).toBe("/whole.mp4");
    expect(element.getAttribute("data-media-start")).toBe("0");
    expect(element.getAttribute("preload")).toBe("auto");
    expect(element.playsInline).toBe(true);
    expect(element.muted).toBe(true);
    expect(screen.getByTestId("vod-player").getAttribute("data-mode")).toBe(
      "file",
    );

    seekable(element);
    ref.current?.seek(360);
    expect(element.currentTime).toBe(360);
    ref.current?.seek(0);
    expect(element.currentTime).toBe(0);

    // Clicking the picture asks the timeline to toggle play.
    fireEvent.click(element);
    expect(onTogglePlay).toHaveBeenCalledTimes(1);
    // So does the big play mark shown while paused (kept out of the tab order).
    const mark = element.parentElement?.querySelector("button");
    expect(mark).toBeTruthy();
    expect(mark?.tabIndex).toBe(-1);
    fireEvent.click(mark!);
    expect(onTogglePlay).toHaveBeenCalledTimes(2);
  });

  it("follows the muted prop, and hides the play mark while playing", () => {
    const { rerenderWith } = setup();
    expect(video().muted).toBe(false);
    rerenderWith({ muted: true, playing: true });
    expect(video().muted).toBe(true);
    expect(video().parentElement?.querySelector("button")).toBeNull();
  });

  it("reports play, pause and end, and names a file that fails to load", () => {
    const { onPlayingChange, onSourceError } = setup();
    const element = video();
    fireEvent.play(element);
    expect(onPlayingChange).toHaveBeenLastCalledWith(true);
    fireEvent.pause(element);
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
    fireEvent.ended(element);
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
    fireEvent.error(element);
    expect(onSourceError).toHaveBeenCalledWith("/whole.mp4");
  });

  it("seeks within its file, clamps at its ends, and waits out a seek in flight", () => {
    const { ref } = setup({ sources: [SEGMENT], timeS: 110, momentId: "seg1" });
    const element = video();
    const state = seekable(element);

    ref.current?.seek(100);
    expect(element.currentTime).toBe(0);
    ref.current?.seek(170);
    expect(element.currentTime).toBe(70);
    // Just past the end still lands on the end (the file's slack), not beyond.
    element.currentTime = 10;
    ref.current?.seek(170.4);
    expect(element.currentTime).toBe(70);
    // Well past either end, the seek waits for a file that covers it instead.
    element.currentTime = 30;
    ref.current?.seek(171);
    expect(element.currentTime).toBe(30);
    ref.current?.seek(99.4);
    expect(element.currentTime).toBe(30);

    // While a seek is in flight, the next one waits for `seeked`.
    state.seeking = true;
    ref.current?.seek(120);
    expect(element.currentTime).toBe(30);
    state.seeking = false;
    fireEvent.seeked(element);
    expect(element.currentTime).toBe(20);
  });

  it("holds a play asked for before the file is ready, and plays once it lands", () => {
    const { ref } = setup({ sources: [SEGMENT], timeS: 110, momentId: "seg1" });
    const element = video();
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockClear();

    ref.current?.seek(120);
    ref.current?.play();
    expect(element.currentTime).toBe(0);
    expect(play).not.toHaveBeenCalled();

    Object.defineProperty(element, "readyState", { get: () => 1 });
    fireEvent.loadedMetadata(element);
    expect(element.currentTime).toBe(20);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("reports not-playing when the browser refuses a play", async () => {
    const { ref, onPlayingChange } = setup();
    const element = video();
    seekable(element);
    ref.current?.seek(60);
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(() =>
      Promise.reject(new Error("blocked")),
    );
    ref.current?.play();
    await flush();
    expect(onPlayingChange).toHaveBeenCalledWith(false);
  });

  it("prefers the moment's own file, keeps it while it covers the playhead, then switches", () => {
    const { rerenderWith } = setup({
      sources: [WHOLE, SEGMENT],
      timeS: 120,
      momentId: "seg1",
    });
    expect(video().getAttribute("src")).toBe("/seg.mp4");
    expect(video().getAttribute("data-media-start")).toBe("100");

    // The moment is no longer under the playhead, but the loaded file still
    // covers it, so playback carries on in the same file.
    rerenderWith({ sources: [WHOLE, SEGMENT], timeS: 130, momentId: null });
    expect(video().getAttribute("src")).toBe("/seg.mp4");

    rerenderWith({ sources: [WHOLE, SEGMENT], timeS: 200, momentId: null });
    expect(video().getAttribute("src")).toBe("/whole.mp4");
  });

  it("reports the time while playing, and stops at the end of the file", () => {
    let frameCallback: ((now: number) => void) | null = null;
    vi.stubGlobal(
      "requestAnimationFrame",
      (callback: (now: number) => void) => {
        frameCallback = callback;
        return 1;
      },
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const { onTime, rerenderWith } = setup({
      sources: [SEGMENT],
      timeS: 110,
      momentId: "seg1",
      playing: true,
    });
    const element = video();
    seekable(element);
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    pause.mockClear();

    const tick = (now: number) =>
      act(() => {
        frameCallback?.(now);
      });
    element.currentTime = 10;
    tick(1000);
    expect(onTime).toHaveBeenLastCalledWith(110);
    tick(1050);
    expect(onTime).toHaveBeenCalledTimes(1);
    element.currentTime = 20;
    tick(1150);
    expect(onTime).toHaveBeenLastCalledWith(120);

    element.currentTime = 70;
    tick(1300);
    expect(pause).toHaveBeenCalled();
    expect(onTime).toHaveBeenLastCalledWith(170);

    rerenderWith({ playing: false });
  });

  it("plays a zero-length file at its single instant, then stops there", () => {
    const zero: PreviewSource = {
      candidateId: "z1",
      url: "/zero.mp4",
      startS: 100,
      endS: 100,
    };
    const { ref, onTime, rerenderWith } = setup({
      sources: [zero],
      timeS: 100,
      momentId: "z1",
    });
    const element = video();
    expect(element.getAttribute("data-media-start")).toBe("100");
    seekable(element);

    element.currentTime = 5;
    ref.current?.seek(101);
    expect(element.currentTime).toBe(5);
    ref.current?.seek(100);
    expect(element.currentTime).toBe(0);

    // Playing such a file reaches its end immediately and reports it.
    let frameCallback: ((now: number) => void) | null = null;
    vi.stubGlobal(
      "requestAnimationFrame",
      (callback: (now: number) => void) => {
        frameCallback = callback;
        return 1;
      },
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    pause.mockClear();
    rerenderWith({ playing: true });
    act(() => {
      frameCallback?.(5000);
    });
    expect(pause).toHaveBeenCalled();
    expect(onTime).toHaveBeenLastCalledWith(100);
    rerenderWith({ playing: false });
  });

  it("pauses the file when the player goes away", () => {
    const { unmount, onPlayingChange } = setup({ playing: true });
    seekable(video());
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    pause.mockClear();
    onPlayingChange.mockClear();
    unmount();
    expect(pause).toHaveBeenCalled();
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
  });
});

describe("no video to show", () => {
  it("says where the gap is, for none, some and all of the moments having video", () => {
    const { rerenderWith } = setup({
      sources: [],
      timeS: 0,
      momentsWithVideo: 0,
      momentCount: 3,
    });
    const message = () => screen.getByTestId("vod-player-message").textContent;
    expect(screen.queryByTestId("vod-player-video")).toBeNull();
    expect(message()).toContain("No video at 0:00");
    expect(message()).toContain("None of the top moments has video yet.");

    rerenderWith({
      sources: [],
      timeS: 0,
      momentsWithVideo: 3,
      momentCount: 3,
    });
    expect(message()).toContain(
      "There's video around each top moment: pick one to watch it.",
    );

    rerenderWith({
      sources: [],
      timeS: 0,
      momentsWithVideo: 1,
      momentCount: 3,
    });
    expect(message()).toContain(
      "There's video around 1 of the 3 top moments: pick one to watch it.",
    );

    // Files exist but none covers this playhead (or an hour-plus one).
    rerenderWith({
      sources: [SEGMENT],
      timeS: 20,
      momentsWithVideo: 1,
      momentCount: 3,
    });
    expect(message()).toContain("No video at 0:20");
    rerenderWith({
      sources: [SEGMENT],
      timeS: 3723,
      momentsWithVideo: 1,
      momentCount: 3,
    });
    expect(message()).toContain("No video at 1:02:03");
  });

  it("tolerates seek/play/pause with nothing to play", () => {
    const { ref, onTime } = setup({ sources: [], timeS: 0 });
    expect(() => {
      ref.current?.seek(10);
      ref.current?.play();
      ref.current?.pause();
    }).not.toThrow();
    expect(onTime).not.toHaveBeenCalled();
  });
});

describe("frame states and notes", () => {
  it("shows a loading frame while the source is undecided, handle inert", () => {
    const { ref, onTime } = setup({ mode: { kind: "pending" }, sources: [] });
    expect(screen.getByTestId("vod-player").getAttribute("data-mode")).toBe(
      "pending",
    );
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe(
      "Loading the player…",
    );
    expect(screen.queryByTestId("vod-player-video")).toBeNull();
    expect(() => {
      ref.current?.seek(5);
      ref.current?.play();
      ref.current?.pause();
    }).not.toThrow();
    expect(onTime).not.toHaveBeenCalled();
  });

  it("shows why there is no video, with a Try again that retries", () => {
    const { onRetry } = setup({
      mode: {
        kind: "none",
        note: "The server didn't answer, so there's no video to play here.",
      },
      sources: [],
    });
    const message = screen.getByTestId("vod-player-message");
    expect(message.textContent).toContain("No video");
    expect(message.textContent).toContain("The server didn't answer");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("puts the fallback note under the file player, retrying inline when offered", () => {
    const note =
      "Twitch's player didn't load, so only the video around each top moment plays here.";
    const { onRetry, rerenderWith } = setup({ mode: { kind: "file", note } });
    expect(video()).toBeTruthy();
    const element = screen.getByTestId("vod-player-note");
    expect(element.textContent).toContain(note);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Without a retry on offer, the note is just words (and a file with no
    // note shows no line at all).
    rerenderWith({ mode: { kind: "file", note }, onRetry: undefined });
    expect(screen.getByTestId("vod-player-note").textContent).toContain(note);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    rerenderWith({ mode: { kind: "file", note: null }, onRetry: undefined });
    expect(screen.queryByTestId("vod-player-note")).toBeNull();
  });

  it("says Twitch is opening over its frame until told otherwise", () => {
    const { rerenderWith } = setup({
      mode: { kind: "twitch", videoId: "123" },
      twitchOpening: true,
    });
    expect(screen.getByTestId("vod-player-opening").textContent).toContain(
      "Opening the VOD on Twitch…",
    );
    rerenderWith({ twitchOpening: false });
    expect(screen.queryByTestId("vod-player-opening")).toBeNull();
  });
});

describe("Twitch's player", () => {
  const twitchMode = { kind: "twitch", videoId: "2345678901" } as const;

  it("opens paused at the playhead, announces ready, and plays and pauses through the handle", async () => {
    const { ref, onPlayingChange, onTwitchStatus } = setup({
      mode: twitchMode,
      timeS: 3723,
    });
    await flush();

    expect(twitch.players).toHaveLength(1);
    const [player] = twitch.players;
    expect(player.options).toMatchObject({
      video: "2345678901",
      parent: [window.location.hostname],
      width: "100%",
      height: "100%",
      autoplay: false,
      time: "1h2m3s",
    });
    expect(
      screen.getByTestId("vod-player-twitch").contains(player.element),
    ).toBe(true);
    expect(onTwitchStatus).toHaveBeenCalledWith("loading");
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);

    player.fire("ready");
    expect(onTwitchStatus).toHaveBeenLastCalledWith("ready");
    // Twitch's own start time is whole seconds; the exact playhead follows.
    expect(player.seek).toHaveBeenLastCalledWith(3723);

    ref.current?.play();
    expect(player.play).toHaveBeenCalledTimes(1);
    player.fire("playing");
    expect(onPlayingChange).toHaveBeenLastCalledWith(true);
    ref.current?.pause();
    expect(player.pause).toHaveBeenCalledTimes(1);
    player.fire("pause");
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
    player.fire("ended");
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
  });

  it("applies a seek asked for before the player is ready, once it is", async () => {
    const pending: {
      resolve: ((player: typeof FakeTwitchPlayer) => void) | null;
    } = { resolve: null };
    twitch.load.mockImplementation(
      () =>
        new Promise<typeof FakeTwitchPlayer>((resolve) => {
          pending.resolve = resolve;
        }),
    );
    const { ref, rerenderWith } = setup({ mode: twitchMode, timeS: 10 });
    ref.current?.play();
    ref.current?.seek(42);
    rerenderWith({ mode: twitchMode, timeS: 20 });
    expect(twitch.players).toHaveLength(0);
    const resolveLoad = pending.resolve;
    if (!resolveLoad) throw new Error("the embed load never started");

    resolveLoad(FakeTwitchPlayer);
    await flush();
    const [player] = twitch.players;
    // Built at the latest playhead…
    expect(player.options).toMatchObject({ time: "0h0m20s" });
    player.fire("ready");
    // …then sent the seek that was asked for while it loaded.
    expect(player.seek).toHaveBeenLastCalledWith(42);
    ref.current?.play();
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  it("coalesces dragging seeks, but a settling seek goes at once", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    try {
      const { ref } = setup({ mode: twitchMode, timeS: 0 });
      await flush();
      const [player] = twitch.players;
      player.fire("ready");
      player.seek.mockClear();

      ref.current?.seek(100, false);
      ref.current?.seek(160, false);
      expect(player.seek).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(299);
      });
      expect(player.seek).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(player.seek).toHaveBeenCalledTimes(1);
      expect(player.seek).toHaveBeenLastCalledWith(160);

      ref.current?.seek(200);
      expect(player.seek).toHaveBeenLastCalledWith(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores the player's stale reported time just after a seek, until it catches up", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    try {
      const { ref, onTime } = setup({ mode: twitchMode, timeS: 0 });
      await flush();
      const [player] = twitch.players;
      player.fire("ready");
      player.fire("playing");
      onTime.mockClear();

      ref.current?.seek(100);
      player.time = 0;
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(onTime).not.toHaveBeenCalled();

      player.time = 101;
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(onTime).toHaveBeenCalledWith(101);

      player.time = 102;
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(onTime).toHaveBeenLastCalledWith(102);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows Twitch's own seeks but not the echo of an older seek of ours", async () => {
    const { ref, onTime } = setup({ mode: twitchMode, timeS: 0 });
    await flush();
    const [player] = twitch.players;
    player.fire("ready");
    ref.current?.seek(100);
    ref.current?.seek(200);
    onTime.mockClear();

    player.fire("seek", { position: 100 });
    expect(onTime).not.toHaveBeenCalled();
    player.fire("seek", { position: 200 });
    expect(onTime).toHaveBeenLastCalledWith(200);
    player.fire("seek", { position: 300 });
    expect(onTime).toHaveBeenLastCalledWith(300);
    player.fire("seek", { position: "300" });
    player.fire("seek");
    expect(onTime).toHaveBeenCalledTimes(2);
  });

  it("reports failure when the embed script cannot load", async () => {
    twitch.load.mockRejectedValue(new Error("blocked"));
    const { onTwitchStatus } = setup({ mode: twitchMode, timeS: 0 });
    await flush();
    expect(onTwitchStatus).toHaveBeenLastCalledWith("failed");
    expect(screen.getByTestId("vod-player-twitch")).toBeTruthy();
  });

  it("reports a timeout when the player never readies", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { onTwitchStatus } = setup({ mode: twitchMode, timeS: 0 });
      await flush();
      const [player] = twitch.players;
      expect(player).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(8000);
      });
      expect(onTwitchStatus).toHaveBeenLastCalledWith("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses the player, drops its frame and cancels a trailing seek on unmount", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    try {
      const { ref, unmount, onPlayingChange } = setup({
        mode: twitchMode,
        timeS: 0,
      });
      await flush();
      const [player] = twitch.players;
      player.fire("ready");
      ref.current?.seek(100, false);
      player.seek.mockClear();
      player.pause.mockClear();
      onPlayingChange.mockClear();

      unmount();
      expect(player.pause).toHaveBeenCalled();
      expect(player.element.isConnected).toBe(false);
      expect(onPlayingChange).toHaveBeenLastCalledWith(false);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(player.seek).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
