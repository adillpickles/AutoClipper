// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { Activity } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StreamTimeline } from "@/components/stream-timeline";
import type { Candidate, CandidateMedia } from "@/lib/api/types";

const api = vi.hoisted(() => ({
  getCandidateMedia: vi.fn(),
  getHealth: vi.fn(),
  getJob: vi.fn(),
  resolveUrl: vi.fn((url: string) => `http://api.test${url}`),
}));

// Browser mock mode unless a test says the app talks to a server.
const mode = vi.hoisted(() => ({ browserMock: true }));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getApiClient: () => api,
  isMockMode: () => mode.browserMock,
}));

interface FakePlayer {
  element: HTMLElement;
  options: Record<string, unknown>;
  seek: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  time: number;
  fire: (event: string, params?: unknown) => void;
}

// Twitch's script is never loaded in tests: a fake player stands in for it.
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

const OVERLAPPING_CANDIDATES: Candidate[] = [
  {
    candidate_id: "c001",
    rank: 1,
    score: 3.4,
    start_s: 118,
    end_s: 148,
    source: "both",
    n_viewer_clips: 3,
    top_signals: ["chat_msg_rate_z", "audio_rms_max_z"],
    title: "Loud audio & laughing chat",
  },
  {
    candidate_id: "c002",
    rank: 2,
    score: 2.9,
    start_s: 130,
    end_s: 165,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: ["audio_rms_max_z"],
    title: "Loud audio spike",
  },
  {
    candidate_id: "c003",
    rank: 3,
    score: 1.5,
    start_s: 260,
    end_s: 290,
    source: "viewer_clips",
    n_viewer_clips: 1,
    top_signals: [],
  },
];

function media(
  candidateId: string,
  preview: Partial<CandidateMedia["preview"]>,
): CandidateMedia {
  return {
    job_id: "job_1",
    candidate_id: candidateId,
    video_id: "9000000001",
    preview: {
      status: "available",
      kind: "video_file",
      url: "/api/v1/media/med_whole",
      media_start_s: 0,
      media_end_s: 360,
      reason: null,
      message: null,
      ...preview,
    },
    export: {
      status: "available",
      reason: null,
      message: null,
      min_start_s: 0,
      max_end_s: 360,
      max_duration_s: 90,
      layouts: ["center_crop"],
    },
  };
}

/** Previews only around #1 and #3, as a real analysis without a local file has. */
function segmentMedia(_job: string, id: string): Promise<CandidateMedia> {
  if (id === "c001") {
    return Promise.resolve(
      media(id, {
        url: "/api/v1/media/med_seg1",
        media_start_s: 100,
        media_end_s: 170,
      }),
    );
  }
  if (id === "c003") {
    return Promise.resolve(
      media(id, {
        url: "/api/v1/media/med_seg3",
        media_start_s: 250,
        media_end_s: 300,
      }),
    );
  }
  return Promise.resolve(
    media(id, {
      status: "unavailable",
      kind: null,
      url: null,
      media_start_s: null,
      media_end_s: null,
      reason: "fetch_failed",
    }),
  );
}

/** The app talks to a server whose jobs are `runner`'s, for a job of Twitch video `videoId`. */
function useServer(
  runner: "pipeline" | "mock",
  videoId = "2345678901",
  videoPath: string | null = null,
) {
  mode.browserMock = false;
  api.getHealth.mockResolvedValue({ status: "ok", job_runner: runner });
  api.getJob.mockResolvedValue({
    job_id: "job_1",
    video_id: videoId,
    video_path: videoPath,
  });
}

/** A video element jsdom can seek: loaded, and `seeking` while `state.seeking` says so. */
function seekable(video: HTMLElement, state = { seeking: false }) {
  Object.defineProperty(video, "readyState", { get: () => 4 });
  Object.defineProperty(video, "seeking", { get: () => state.seeking });
  return state;
}

/** `onSelect` is the timeline's `onOpen`: it opens the moment's clip pop-up. */
function renderTimeline(
  overrides: Partial<Omit<Parameters<typeof StreamTimeline>[0], "onOpen">> = {},
) {
  const onSelect = vi.fn();
  const props = {
    jobId: "job_1",
    durationS: 360,
    candidates: OVERLAPPING_CANDIDATES,
    selectedId: "c001" as string | null,
    ...overrides,
    onOpen: onSelect,
  };
  const view = render(<StreamTimeline {...props} />);
  return { ...view, props, onSelect };
}

/** Give the scrub track a 360 px box at x = 0 so 1 px = 1 s on a 360 s VOD. */
function sizeTrack(): HTMLElement {
  const track = screen.getByTestId("scrub-track");
  track.getBoundingClientRect = () =>
    ({
      left: 0,
      width: 360,
      top: 0,
      height: 80,
      right: 360,
      bottom: 80,
    }) as DOMRect;
  return track;
}

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Let every pending request answer, and the renders they cause happen. */
async function settle() {
  for (let i = 0; i < 5; i += 1) await flushPromises();
}

const playhead = () => screen.getByRole("slider", { name: "Playhead" });

describe("StreamTimeline", () => {
  beforeEach(() => {
    mode.browserMock = true;
    twitch.players.length = 0;
    twitch.load.mockReset();
    twitch.load.mockResolvedValue(FakeTwitchPlayer);
    api.getCandidateMedia.mockReset();
    api.getCandidateMedia.mockImplementation((_job: string, id: string) =>
      Promise.resolve(media(id, {})),
    );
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
  });

  it("draws each moment's span at its true time with its rank inside", () => {
    renderTimeline();

    const span1 = document.querySelector(
      '[data-span-id="c001"]',
    ) as HTMLElement;
    const span3 = document.querySelector(
      '[data-span-id="c003"]',
    ) as HTMLElement;
    expect(span1.getAttribute("data-span-left-pct")).toBe(
      ((118 / 360) * 100).toFixed(2),
    );
    expect(span1.getAttribute("data-span-width-pct")).toBe(
      ((30 / 360) * 100).toFixed(2),
    );
    expect(
      document.querySelector('[data-rank-label="c001"]')?.textContent,
    ).toBe("1");
    expect(Number.parseFloat(span3.style.left)).toBeCloseTo(
      (260 / 360) * 100,
      3,
    );

    // No rank pins hang under the track: the labels sit inside it, in lanes.
    for (const id of ["c001", "c002", "c003"]) {
      const label = document.querySelector(`[data-rank-label="${id}"]`);
      expect(label?.getAttribute("data-lane")).toBe("0");
      expect(screen.getByTestId("scrub-track").contains(label)).toBe(true);
    }
    expect(screen.queryByRole("button", { name: /^Rank #/ })).toBeNull();

    // The legend explains the spans; no made-up activity curve is drawn.
    const legend = screen.getByRole("list", { name: "Timeline legend" });
    expect(legend.textContent).toContain("Top moment");
    expect(legend.textContent).not.toMatch(/chat|loudness/i);
    expect(screen.queryByTestId("activity-curve")).toBeNull();
  });

  it("starts zoomed to the analyzed range, with a way to see the whole VOD", () => {
    renderTimeline({ analysisRange: { start_s: 100, end_s: 300 } });

    const shows = screen.getByRole("radiogroup", { name: "Timeline shows" });
    const zoom = screen.getByRole("radio", { name: "Analyzed 1:40–5:00" });
    expect(shows.contains(zoom)).toBe(true);
    expect(zoom.getAttribute("aria-checked")).toBe("true");
    // Every position is on the range's scale: 118 s is 9% of the way from 1:40 to 5:00.
    const span = () =>
      document.querySelector('[data-span-id="c001"]') as HTMLElement;
    expect(span().getAttribute("data-span-left-pct")).toBe("9.00");
    const ticks = () =>
      [...document.querySelectorAll("[data-ruler-tick]")].map((tick) =>
        tick.getAttribute("data-ruler-tick"),
      );
    expect(ticks()[0]).toBe("100");
    expect(ticks().at(-1)).toBe("300");
    expect(
      screen.getByTestId("scrub-track").getAttribute("aria-valuemin"),
    ).toBe("100");
    expect(screen.queryAllByTestId("not-analyzed")).toHaveLength(0);

    fireEvent.click(screen.getByRole("radio", { name: "Whole VOD" }));
    expect(span().getAttribute("data-span-left-pct")).toBe(
      ((118 / 360) * 100).toFixed(2),
    );
    expect(ticks()[0]).toBe("0");
    // What wasn't analyzed is dimmed, and the legend says so.
    const outside = screen.getAllByTestId("not-analyzed");
    expect(outside).toHaveLength(2);
    expect(Number.parseFloat(outside[0].style.width)).toBeCloseTo(
      (100 / 360) * 100,
      3,
    );
    // The band after the range runs from 5:00 to the end.
    expect(Number.parseFloat(outside[1].style.width)).toBeCloseTo(
      (60 / 360) * 100,
      3,
    );
    // A lighter band with a dashed edge at the range, visible with or without a curve.
    expect(outside[0].className).toContain("bg-surface-elevated");
    expect(outside[0].className).toContain("border-dashed");
    expect(
      screen.getByRole("list", { name: "Timeline legend" }).textContent,
    ).toContain("Not analyzed");
  });

  it("says video, not VOD or stream, on a YouTube video's timeline", async () => {
    useServer("pipeline", "yt-AbCdEfGhIjK");
    renderTimeline({ analysisRange: { start_s: 100, end_s: 300 } });
    await settle();

    expect(screen.getByRole("region", { name: "Video player" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "VOD player" })).toBeNull();
    expect(screen.getByRole("radio", { name: "Whole video" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Whole VOD" })).toBeNull();

    // Both keyboard help sentences say video, not stream.
    fireEvent.click(screen.getByRole("button", { name: "About the timeline" }));
    expect(
      screen.getByRole("dialog", { name: "About the timeline" }).textContent,
    ).toContain("arrows move through the video");
    const hint = document.getElementById(
      playhead().getAttribute("aria-describedby")!,
    );
    expect(hint?.textContent).toContain("move through the video");
    expect(hint?.textContent).not.toContain("stream");
  });

  it("offers no zoom without a range, or for one covering the whole VOD", () => {
    renderTimeline();
    expect(
      screen.queryByRole("radiogroup", { name: "Timeline shows" }),
    ).toBeNull();
    cleanup();
    renderTimeline({ analysisRange: { start_s: 0, end_s: 360 } });
    expect(
      screen.queryByRole("radiogroup", { name: "Timeline shows" }),
    ).toBeNull();
  });

  it("centres each rank label on its span, even at the stream's start and end", () => {
    const edges: Candidate[] = [
      { ...OVERLAPPING_CANDIDATES[0], start_s: 0, end_s: 8 },
      { ...OVERLAPPING_CANDIDATES[1], start_s: 352, end_s: 360 },
      OVERLAPPING_CANDIDATES[2],
    ];
    renderTimeline({ candidates: edges });

    const centre = (id: string) =>
      document
        .querySelector(`[data-rank-label="${id}"]`)
        ?.getAttribute("data-center-pct");
    // The label's CSS keeps these off the track's very edges (`clamp`).
    expect(centre("c001")).toBe(((4 / 360) * 100).toFixed(2));
    expect(centre("c002")).toBe(((356 / 360) * 100).toFixed(2));
    expect(centre("c003")).toBe(((275 / 360) * 100).toFixed(2));
  });

  it("counts a moment that runs to the end when the playhead is at End", () => {
    const tail: Candidate[] = [
      { ...OVERLAPPING_CANDIDATES[0], start_s: 330, end_s: 360 },
    ];
    const { onSelect } = renderTimeline({ candidates: tail });
    const slider = playhead();

    fireEvent.keyDown(slider, { key: "End" });
    expect(slider.getAttribute("aria-valuenow")).toBe("360");
    expect(slider.getAttribute("aria-valuetext")).toContain("inside moment 1");
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(tail[0]);

    // The track's right edge maps to the end too, and the bar names the moment there.
    onSelect.mockClear();
    fireEvent.keyDown(slider, { key: "Home" });
    const track = sizeTrack();
    fireEvent.pointerDown(track, { clientX: 360, pointerId: 1 });
    fireEvent.pointerUp(track, { clientX: 360, pointerId: 1 });
    fireEvent.click(
      within(screen.getByTestId("current-moment")).getByRole("button", {
        name: "Open clip 1",
      }),
    );
    expect(onSelect).toHaveBeenCalledWith(tail[0]);
  });

  it("moves the player to a clicked moment's start, and the bar offers its clip", () => {
    const { onSelect } = renderTimeline({
      selectedId: null,
      scores: new Map([["c001", 99]]),
    });
    const track = sizeTrack();

    // 140 s is inside both #1 and #2: the better rank wins, played from its start.
    fireEvent.pointerDown(track, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(track, { clientX: 140, pointerId: 1 });
    expect(playhead().getAttribute("aria-valuenow")).toBe("118");
    const current = screen.getByTestId("current-moment");
    expect(current.textContent).toContain("Loud audio & laughing chat");
    expect(current.textContent).toContain("Score 99");
    // A click moves the player; it never opens a pop-up by itself.
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByTestId("current-moment")).getByRole("button", {
        name: "Open clip 1",
      }),
    );
    expect(onSelect).toHaveBeenCalledWith(OVERLAPPING_CANDIDATES[0]);

    // An empty stretch: the playhead goes there, and the bar offers the next moment.
    fireEvent.pointerDown(track, { clientX: 20, pointerId: 2 });
    fireEvent.pointerUp(track, { clientX: 20, pointerId: 2 });
    expect(playhead().getAttribute("aria-valuenow")).toBe("20");
    expect(screen.queryByTestId("current-moment")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: /^Go to moment 1, in 1:38/ }),
    );
    expect(playhead().getAttribute("aria-valuenow")).toBe("118");
  });

  it("snaps to a top moment's start while dragging, and lets go when dragged on", () => {
    const { onSelect } = renderTimeline();
    const track = sizeTrack();
    const value = () => playhead().getAttribute("aria-valuenow");
    const snapped = () =>
      screen.getByTestId("playhead").getAttribute("data-snapped");

    // 1 px is 1 s here. #3 starts at 260 s; a mouse's magnet reaches 12 px.
    fireEvent.pointerDown(track, { clientX: 200, pointerId: 1 });
    expect(value()).toBe("200");
    fireEvent.pointerMove(track, { clientX: 240, pointerId: 1 });
    expect(value()).toBe("240");
    expect(snapped()).toBeNull();
    fireEvent.pointerMove(track, { clientX: 250, pointerId: 1 });
    expect(value()).toBe("260");
    expect(snapped()).toBe("true");
    expect(
      document
        .querySelector('[data-span-id="c003"]')
        ?.getAttribute("data-snapped"),
    ).toBe("true");
    expect(track.getAttribute("data-dragging")).toBe("true");
    // It holds a little past the start, then lets go.
    fireEvent.pointerMove(track, { clientX: 275, pointerId: 1 });
    expect(value()).toBe("260");
    fireEvent.pointerMove(track, { clientX: 285, pointerId: 1 });
    expect(value()).toBe("285");
    expect(snapped()).toBeNull();
    fireEvent.pointerUp(track, { clientX: 285, pointerId: 1 });
    expect(track.getAttribute("data-dragging")).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();

    // A finger gets a wider magnet.
    fireEvent.pointerDown(track, {
      clientX: 200,
      pointerId: 2,
      pointerType: "touch",
    });
    fireEvent.pointerMove(track, {
      clientX: 241,
      pointerId: 2,
      pointerType: "touch",
    });
    expect(value()).toBe("260");
    fireEvent.pointerUp(track, { clientX: 241, pointerId: 2 });
  });

  it("captures the pointer while dragging so scrubbing continues past the track's edges", () => {
    renderTimeline();
    const track = sizeTrack();
    const capture = vi.fn();
    track.setPointerCapture = capture;

    fireEvent.pointerDown(track, { clientX: 100, pointerId: 7 });
    expect(capture).toHaveBeenCalledWith(7);
    // Past the right edge the playhead clamps to the end.
    fireEvent.pointerMove(track, { clientX: 900, pointerId: 7 });
    expect(playhead().getAttribute("aria-valuenow")).toBe("360");
  });

  it("shows the time and moment title while hovering, and hides it on leave", async () => {
    renderTimeline();
    const track = sizeTrack();

    fireEvent.pointerEnter(track);
    fireEvent.pointerMove(track, { clientX: 150 });
    const preview = screen.getByTestId("scrub-preview");
    expect(preview.textContent).toContain("2:30");
    expect(preview.textContent).toContain("#2 · Loud audio spike");
    expect(preview.textContent).toContain("Click to play it");
    expect(
      Number.parseFloat(screen.getByTestId("hover-line").style.left),
    ).toBeCloseTo((150 / 360) * 100, 3);
    // Hovering doesn't move the player.
    expect(playhead().getAttribute("aria-valuenow")).toBe("118");

    fireEvent.pointerMove(track, { clientX: 20 });
    expect(screen.getByTestId("scrub-preview").textContent).not.toContain("#");

    fireEvent.pointerLeave(track);
    expect(
      screen.getByTestId("scrub-preview").getAttribute("data-visible"),
    ).toBe("false");
    expect(screen.queryByTestId("hover-line")).toBeNull();
    // The playhead is the player's position: it stays.
    expect(screen.getByTestId("playhead")).toBeTruthy();
    await flushPromises();
  });

  it("moves through the stream, jumps between top moments and opens them from the keyboard", async () => {
    const { onSelect } = renderTimeline({ selectedId: null });
    await settle();
    const slider = playhead();
    seekable(screen.getByTestId("vod-player-video"));

    // Starts at the best moment.
    expect(slider.getAttribute("aria-valuenow")).toBe("118");
    expect(slider.getAttribute("aria-valuetext")).toContain("inside moment 1");

    fireEvent.keyDown(slider, { key: "PageDown" });
    expect(slider.getAttribute("aria-valuenow")).toBe("130");
    fireEvent.keyDown(slider, { key: "PageDown" });
    expect(slider.getAttribute("aria-valuenow")).toBe("260");
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith(OVERLAPPING_CANDIDATES[2]);
    fireEvent.keyDown(slider, { key: "PageUp" });
    expect(slider.getAttribute("aria-valuenow")).toBe("130");

    // The bar's buttons do the same.
    fireEvent.click(screen.getByRole("button", { name: "Next moment" }));
    expect(slider.getAttribute("aria-valuenow")).toBe("260");
    expect(
      screen
        .getByRole("button", { name: "Next moment" })
        .hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Previous moment" }));
    expect(slider.getAttribute("aria-valuenow")).toBe("130");

    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider.getAttribute("aria-valuenow")).toBe("0");
    expect(slider.getAttribute("aria-valuetext")).toContain(
      "no ranked moment here",
    );
    // Space plays (the sample video covers 0:00 here), and never opens a clip.
    onSelect.mockClear();
    fireEvent.keyDown(slider, { key: " " });
    expect(onSelect).not.toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();

    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider.getAttribute("aria-valuenow")).toBe("4"); // 1 % of 360 s, rounded
    fireEvent.keyDown(slider, { key: "End" });
    expect(slider.getAttribute("aria-valuenow")).toBe("360");
  });

  it("lists the top moments in stream order: a row plays it, its icon opens the clip", async () => {
    const { onSelect } = renderTimeline({
      scores: new Map([
        ["c001", 99],
        ["c002", 75],
        ["c003", 50],
      ]),
    });
    await settle();
    const video = screen.getByTestId("vod-player-video");
    Object.defineProperty(video, "readyState", { get: () => 4 });
    const rows = screen.getAllByRole("button", { name: /^Play moment/ });
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Play moment 1 from 1:58: Loud audio & laughing chat",
      "Play moment 2 from 2:10: Loud audio spike",
      "Play moment 3 from 4:20: Viewer-clipped moment",
    ]);
    expect(rows[0].textContent).toContain("Score 99");
    // The row under the playhead is marked.
    expect(rows[0].getAttribute("aria-current")).toBe("true");
    expect(rows[2].getAttribute("aria-current")).toBeNull();

    fireEvent.click(rows[2]);
    expect(playhead().getAttribute("aria-valuenow")).toBe("260");
    expect((video as HTMLVideoElement).currentTime).toBe(260);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(
      screen
        .getByRole("button", { name: /^Play moment 3/ })
        .getAttribute("aria-current"),
    ).toBe("true");
    expect(onSelect).not.toHaveBeenCalled();

    const list = screen.getByTestId("moment-list");
    fireEvent.click(within(list).getByRole("button", { name: "Open clip 2" }));
    expect(onSelect).toHaveBeenCalledWith(OVERLAPPING_CANDIDATES[1]);
    // Opening a clip pauses the player.
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  });

  it("outlines the moment whose clip is open", () => {
    const { rerender, props } = renderTimeline();
    const span = (id: string) =>
      document.querySelector(`[data-span-id="${id}"]`) as HTMLElement;
    expect(span("c001").className).toContain("border-ink-primary");
    expect(span("c002").className).not.toContain("border-ink-primary");

    rerender(<StreamTimeline {...props} selectedId="c002" />);
    expect(span("c002").className).toContain("border-ink-primary");
  });

  it("shows a preview frame while scrubbing when one preview covers the whole VOD", async () => {
    renderTimeline();
    const track = sizeTrack();

    fireEvent.pointerEnter(track);
    await flushPromises();
    // Best rank first, and it covers the whole VOD, so no further requests.
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);
    expect(api.getCandidateMedia).toHaveBeenCalledWith("job_1", "c001");

    fireEvent.pointerMove(track, { clientX: 20 });
    const frame = screen.getByTestId("scrub-frame") as HTMLVideoElement;
    expect(frame.getAttribute("src")).toBe(
      "http://api.test/api/v1/media/med_whole",
    );
    expect(frame.muted).toBe(true);

    // Leaving keeps the same video mounted (hidden), so hovering again doesn't reload it.
    fireEvent.pointerLeave(track);
    expect(screen.getByTestId("scrub-frame")).toBe(frame);
    fireEvent.pointerMove(track, { clientX: 30 });
    expect(screen.getByTestId("scrub-frame")).toBe(frame);
    expect(frame.getAttribute("data-showing")).toBe("true");

    // A file that fails to load falls back to the text-only label.
    fireEvent.error(frame);
    expect(frame.getAttribute("data-showing")).toBe("false");
    expect(screen.getByTestId("scrub-preview").textContent).toContain("0:30");
  });

  it("unloads the preview video when the timeline goes away", async () => {
    const { unmount } = renderTimeline();
    const track = sizeTrack();
    fireEvent.pointerEnter(track);
    await flushPromises();
    fireEvent.pointerMove(track, { clientX: 20 });
    const frame = screen.getByTestId("scrub-frame") as HTMLVideoElement;
    const load = vi.fn();
    frame.load = load;
    frame.pause = vi.fn();

    unmount();
    expect(frame.hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("stops asking about previews after one is still preparing, until later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      api.getCandidateMedia.mockImplementation((_job: string, id: string) =>
        Promise.resolve(
          media(id, {
            status: "preparing",
            kind: null,
            url: null,
            media_start_s: null,
            media_end_s: null,
          }),
        ),
      );
      renderTimeline();
      const track = sizeTrack();

      fireEvent.pointerEnter(track);
      await flushPromises();
      expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);

      // Another hover right away asks nothing: the local file is still being prepared.
      fireEvent.pointerLeave(track);
      fireEvent.pointerEnter(track);
      await flushPromises();
      expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);

      // Later, it asks again, starting with the same moment; now the whole file is ready.
      vi.setSystemTime(Date.now() + 5000);
      api.getCandidateMedia.mockImplementation((_job: string, id: string) =>
        Promise.resolve(media(id, {})),
      );
      fireEvent.pointerEnter(track);
      await flushPromises();
      expect(api.getCandidateMedia).toHaveBeenCalledTimes(2);
      expect(api.getCandidateMedia).toHaveBeenLastCalledWith("job_1", "c001");
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses segment previews only where they cover the scrubbed time", async () => {
    api.getCandidateMedia.mockImplementation((_job: string, id: string) =>
      Promise.resolve(
        id === "c001"
          ? media(id, {
              url: "/api/v1/media/med_seg1",
              media_start_s: 100,
              media_end_s: 170,
            })
          : id === "c003"
            ? media(id, {
                url: "/api/v1/media/med_seg3",
                media_start_s: 250,
                media_end_s: 300,
              })
            : media(id, {
                status: "unavailable",
                kind: null,
                url: null,
                media_start_s: null,
                media_end_s: null,
                reason: "fetch_failed",
              }),
      ),
    );
    renderTimeline();
    const track = sizeTrack();

    fireEvent.pointerEnter(track);
    await flushPromises();
    await flushPromises();
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(3);

    fireEvent.pointerMove(track, { clientX: 270 });
    expect(
      (screen.getByTestId("scrub-frame") as HTMLVideoElement).getAttribute(
        "src",
      ),
    ).toBe("http://api.test/api/v1/media/med_seg3");

    fireEvent.pointerMove(track, { clientX: 140 });
    expect(
      (screen.getByTestId("scrub-frame") as HTMLVideoElement).getAttribute(
        "src",
      ),
    ).toBe("http://api.test/api/v1/media/med_seg1");

    // No preview covers 0:20: text-only label, the video stays mounted but hidden.
    fireEvent.pointerMove(track, { clientX: 20 });
    expect(screen.getByTestId("scrub-frame").getAttribute("data-showing")).toBe(
      "false",
    );
    expect(screen.getByTestId("scrub-preview").textContent).toContain("0:20");
  });

  it("shows a text-only label when preview media is unavailable or the request fails", async () => {
    api.getCandidateMedia.mockImplementation((_job: string, id: string) =>
      id === "c001"
        ? Promise.reject(new Error("network down"))
        : Promise.resolve(
            media(id, {
              status: "unavailable",
              kind: null,
              url: null,
              media_start_s: null,
              media_end_s: null,
              reason: "source_unavailable",
            }),
          ),
    );
    renderTimeline();
    const track = sizeTrack();

    fireEvent.pointerEnter(track);
    await flushPromises();
    await flushPromises();
    fireEvent.pointerMove(track, { clientX: 140 });

    expect(screen.queryByTestId("scrub-frame")).toBeNull();
    expect(screen.getByTestId("scrub-preview").textContent).toContain(
      "#1 · Loud audio & laughing chat",
    );
  });

  it("draws no activity curve or legend entries when the result has none", () => {
    renderTimeline();

    expect(screen.queryByTestId("activity-curve")).toBeNull();
    expect(screen.queryByTestId("activity-summary")).toBeNull();
    const legend = screen.getByRole("list", { name: "Timeline legend" });
    expect(legend.textContent).not.toContain("Chat activity");
    expect(legend.textContent).not.toContain("Loudness");
  });

  it("draws measured chat and loudness behind the spans, with gaps", () => {
    const chat = Array.from({ length: 36 }, (_, i) => (i === 12 ? 8 : 1));
    const loudness: (number | null)[] = Array.from({ length: 36 }, () => -30);
    loudness[20] = null; // a muted stretch
    loudness[21] = null;
    renderTimeline({ activity: { step_s: 10, chat, loudness } });

    const curve = screen.getByTestId("activity-curve");
    expect(curve.getAttribute("aria-hidden")).toBe("true");
    expect(curve.querySelectorAll('[data-activity="chat"]')).toHaveLength(1);
    // The gap splits the loudness line in two.
    expect(curve.querySelectorAll('[data-activity="loudness"]')).toHaveLength(
      2,
    );
    const legend = screen.getByRole("list", { name: "Timeline legend" });
    expect(legend.textContent).toContain("Chat activity");
    expect(legend.textContent).toContain("Loudness");
    expect(screen.getByTestId("activity-summary").textContent).toContain(
      "chat is busiest around 2:05, at 8.0 messages a second",
    );
  });

  it("draws only the family that arrived", () => {
    renderTimeline({
      activity: { step_s: 10, chat: null, loudness: Array(36).fill(-25) },
    });

    const curve = screen.getByTestId("activity-curve");
    expect(curve.querySelectorAll('[data-activity="chat"]')).toHaveLength(0);
    expect(curve.querySelectorAll('[data-activity="loudness"]')).toHaveLength(
      1,
    );
    const legend = screen.getByRole("list", { name: "Timeline legend" });
    expect(legend.textContent).not.toContain("Chat activity");
    expect(screen.getByTestId("activity-summary").textContent).toContain(
      "No chat was measured.",
    );
  });

  it("renders an empty state when there are no candidates", () => {
    renderTimeline({ candidates: [], selectedId: null });

    expect(
      screen.getByRole("heading", {
        level: 3,
        name: "No moments on this timeline",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(api.getCandidateMedia).not.toHaveBeenCalled();
  });

  describe("the player", () => {
    const note = () => screen.queryByTestId("vod-player-note")?.textContent;
    const playerMode = () =>
      screen.getByTestId("vod-player").getAttribute("data-mode");

    it("plays the sample video in browser mock mode, never Twitch's player", async () => {
      renderTimeline();
      await settle();

      expect(playerMode()).toBe("file");
      expect(screen.getByTestId("vod-player-video").getAttribute("src")).toBe(
        "http://api.test/api/v1/media/med_whole",
      );
      expect(note()).toContain("Sample data");
      expect(twitch.load).not.toHaveBeenCalled();
      expect(api.getHealth).not.toHaveBeenCalled();
      expect(document.querySelector("script[src*='twitch']")).toBeNull();
    });

    it("never loads Twitch's player for a --jobs mock server either", async () => {
      useServer("mock");
      api.getCandidateMedia.mockImplementation(segmentMedia);
      renderTimeline();
      await settle();

      expect(playerMode()).toBe("file");
      expect(note()).toContain("Sample data");
      expect(twitch.load).not.toHaveBeenCalled();
      expect(api.getJob).not.toHaveBeenCalled();
    });

    it("plays a job's local file as the whole VOD, without Twitch", async () => {
      useServer("pipeline", "2345678901", "D:/videos/stream.mp4");
      renderTimeline();
      await settle();

      expect(playerMode()).toBe("file");
      expect(note()).toBeUndefined();
      expect(twitch.load).not.toHaveBeenCalled();
    });

    it.each(["upload", "file"] as const)(
      "plays the job's own video straight away when its source is %s, never loading Twitch",
      async (videoSource) => {
        useServer("pipeline");
        api.getJob.mockResolvedValue({
          job_id: "job_1",
          video_id: "2345678901",
          video_path: null,
          video_source: videoSource,
        });
        renderTimeline();
        await settle();

        expect(playerMode()).toBe("file");
        expect(note()).toBeUndefined();
        // No wait on Twitch first: its script is never asked for.
        expect(twitch.load).not.toHaveBeenCalled();
        expect(document.querySelector("script[src*='twitch']")).toBeNull();
        expect(screen.queryByTestId("vod-player-twitch")).toBeNull();
      },
    );

    it("plays in Twitch without asking the server for the moments' media", async () => {
      useServer("pipeline");
      renderTimeline();
      await settle();

      expect(playerMode()).toBe("twitch");
      // A VOD the server downloads: asking would start downloading moments nobody watches.
      expect(api.getCandidateMedia).not.toHaveBeenCalled();
      fireEvent.pointerEnter(sizeTrack());
      fireEvent.focus(playhead());
      await settle();
      expect(api.getCandidateMedia).not.toHaveBeenCalled();
    });

    it("plays the VOD in Twitch's player, both ways in sync with the playhead", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      try {
        useServer("pipeline", "2345678901");
        api.getCandidateMedia.mockImplementation(segmentMedia);
        renderTimeline({ selectedId: null });
        await settle();

        expect(playerMode()).toBe("twitch");
        expect(twitch.load).toHaveBeenCalledTimes(1);
        const [player] = twitch.players;
        expect(player.options).toMatchObject({
          video: "2345678901",
          parent: [window.location.hostname],
          autoplay: false,
          time: "0h1m58s", // the playhead's moment, #1
        });
        expect(
          screen.getByTestId("vod-player-twitch").contains(player.element),
        ).toBe(true);
        // Play waits for the player to be ready.
        const play = screen.getByTestId("player-play");
        expect(play.hasAttribute("disabled")).toBe(true);
        // Until then the frame says what's happening.
        expect(screen.getByTestId("vod-player-opening").textContent).toContain(
          "Opening the VOD on Twitch",
        );
        player.fire("ready");
        expect(play.hasAttribute("disabled")).toBe(false);
        expect(screen.queryByTestId("vod-player-opening")).toBeNull();
        // Twitch opens on whole seconds: once ready it's sent the playhead itself.
        expect(player.seek).toHaveBeenLastCalledWith(118);
        // Twitch's own controls move the playhead.
        player.fire("seek", { position: 200 });
        expect(playhead().getAttribute("aria-valuenow")).toBe("200");

        // The timeline moves the player.
        const track = sizeTrack();
        fireEvent.pointerDown(track, { clientX: 275, pointerId: 1 });
        fireEvent.pointerUp(track, { clientX: 275, pointerId: 1 });
        expect(player.seek).toHaveBeenLastCalledWith(260);

        // Playing moves the playhead.
        fireEvent.click(play);
        expect(player.play).toHaveBeenCalled();
        player.fire("playing");
        expect(play.getAttribute("aria-label")).toBe("Pause");
        player.time = 262;
        act(() => {
          vi.advanceTimersByTime(300);
        });
        expect(playhead().getAttribute("aria-valuenow")).toBe("262");
        player.time = 271;
        act(() => {
          vi.advanceTimersByTime(300);
        });
        expect(playhead().getAttribute("aria-valuenow")).toBe("271");
        player.fire("pause");
        expect(play.getAttribute("aria-label")).toBe("Play");
        // No sound or fullscreen buttons: Twitch's player has its own.
        expect(screen.queryByRole("button", { name: "Mute" })).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to the video around each moment when Twitch's player doesn't load", async () => {
      useServer("pipeline");
      api.getCandidateMedia.mockImplementation(segmentMedia);
      twitch.load.mockRejectedValue(new Error("blocked"));
      renderTimeline({ selectedId: null });
      await settle();

      expect(playerMode()).toBe("file");
      expect(note()).toBe(
        "Twitch's player didn't load, so only the video around each top moment plays here. Try again",
      );
      expect(screen.getByTestId("vod-player-video").getAttribute("src")).toBe(
        "http://api.test/api/v1/media/med_seg1",
      );

      // Moving to #3 loads its file and starts it at the playhead.
      const track = sizeTrack();
      fireEvent.pointerDown(track, { clientX: 275, pointerId: 1 });
      fireEvent.pointerUp(track, { clientX: 275, pointerId: 1 });
      const video = screen.getByTestId("vod-player-video") as HTMLVideoElement;
      expect(video.getAttribute("src")).toBe(
        "http://api.test/api/v1/media/med_seg3",
      );
      Object.defineProperty(video, "readyState", { get: () => 1 });
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(10); // 260 s is 10 s into a file from 250 s

      // Where no file covers the playhead, the frame says so.
      fireEvent.pointerDown(track, { clientX: 20, pointerId: 2 });
      fireEvent.pointerUp(track, { clientX: 20, pointerId: 2 });
      expect(screen.getByTestId("vod-player-message").textContent).toContain(
        "No video at 0:20",
      );
      // #2 has no file of its own, but it starts inside #1's: every top moment has video.
      expect(screen.getByTestId("vod-player-message").textContent).toContain(
        "There's video around each top moment: pick one to watch it.",
      );
      expect(screen.getByTestId("player-play").hasAttribute("disabled")).toBe(
        true,
      );
    });

    it("gives up on a VOD Twitch doesn't open, and says why", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        useServer("pipeline");
        api.getCandidateMedia.mockImplementation(segmentMedia);
        renderTimeline();
        await settle();
        expect(playerMode()).toBe("twitch");

        act(() => {
          vi.advanceTimersByTime(15_000);
        });
        await settle();
        expect(playerMode()).toBe("file");
        expect(note()).toContain("deleted, expired or subscriber-only");
      } finally {
        vi.useRealTimers();
      }
    });

    it("doesn't try Twitch offline", async () => {
      const onLine = vi
        .spyOn(window.navigator, "onLine", "get")
        .mockReturnValue(false);
      try {
        useServer("pipeline");
        api.getCandidateMedia.mockImplementation(segmentMedia);
        renderTimeline();
        await settle();

        expect(twitch.load).not.toHaveBeenCalled();
        expect(note()).toContain("You're offline");
      } finally {
        onLine.mockRestore();
      }
    });

    it("says there is no video when nothing can play", async () => {
      useServer("pipeline");
      api.getCandidateMedia.mockImplementation((_job: string, id: string) =>
        segmentMedia(_job, id === "c001" || id === "c003" ? "c002" : id),
      );
      twitch.load.mockRejectedValue(new Error("blocked"));
      renderTimeline();
      await settle();

      expect(playerMode()).toBe("none");
      expect(screen.getByTestId("vod-player-message").textContent).toContain(
        "so there's no video to play here.",
      );
    });

    it("says there's no video when the sample file can't load, and doesn't take it back", async () => {
      renderTimeline();
      await settle();
      expect(playerMode()).toBe("file");

      // The file 404s (the sample videos weren't made): the player drops it and says so.
      fireEvent.error(screen.getByTestId("vod-player-video"));
      await settle();
      expect(playerMode()).toBe("none");
      expect(screen.getByTestId("vod-player-message").textContent).toContain(
        "Sample data",
      );
      expect(screen.getByTestId("player-play").hasAttribute("disabled")).toBe(
        true,
      );

      // Hovering asks about the other moments, which answer with the same file: it stays out.
      fireEvent.pointerEnter(sizeTrack());
      await settle();
      expect(api.getCandidateMedia).toHaveBeenCalledWith("job_1", "c002");
      expect(playerMode()).toBe("none");
      expect(screen.queryByTestId("vod-player-video")).toBeNull();
    });

    it("says how many top moments have video when not all do", async () => {
      useServer("pipeline");
      api.getCandidateMedia.mockImplementation((job: string, id: string) =>
        segmentMedia(job, id === "c003" ? "c003" : "c002"),
      );
      twitch.load.mockRejectedValue(new Error("blocked"));
      renderTimeline({ selectedId: null });
      await settle();

      expect(playerMode()).toBe("file");
      expect(screen.getByTestId("vod-player-message").textContent).toContain(
        "There's video around 1 of the 3 top moments: pick one to watch it.",
      );
    });

    it("reopens Twitch's player at the playhead, paused, after the page was hidden", async () => {
      useServer("pipeline");
      const onOpen = vi.fn();
      const props = {
        jobId: "job_1",
        durationS: 360,
        candidates: OVERLAPPING_CANDIDATES,
        selectedId: null,
        onOpen,
      };
      const view = render(
        <Activity mode="visible">
          <StreamTimeline {...props} />
        </Activity>,
      );
      await settle();
      const [first] = twitch.players;
      first.fire("ready");
      const track = sizeTrack();
      fireEvent.pointerDown(track, { clientX: 275, pointerId: 1 });
      fireEvent.pointerUp(track, { clientX: 275, pointerId: 1 });
      first.fire("playing");
      const play = () => screen.getByTestId("player-play");
      expect(play().getAttribute("aria-label")).toBe("Pause");

      // The clip editor opens: the results page stays, hidden.
      view.rerender(
        <Activity mode="hidden">
          <StreamTimeline {...props} />
        </Activity>,
      );
      await settle();
      expect(play().getAttribute("aria-label")).toBe("Play");

      // Back: a new player opens where the playhead is, and is told so once ready.
      view.rerender(
        <Activity mode="visible">
          <StreamTimeline {...props} />
        </Activity>,
      );
      await settle();
      expect(twitch.players).toHaveLength(2);
      const second = twitch.players[1];
      expect(second.options).toMatchObject({ time: "0h4m20s" });
      second.fire("ready");
      expect(second.seek).toHaveBeenLastCalledWith(260);
      expect(playhead().getAttribute("aria-valuenow")).toBe("260");
      expect(play().getAttribute("aria-label")).toBe("Play");
    });

    it("stops the video when a clip's pop-up opens, however it opens", async () => {
      const { rerender, props } = renderTimeline({ selectedId: null });
      await settle();
      const video = screen.getByTestId("vod-player-video");
      seekable(video);
      fireEvent.click(screen.getByTestId("player-play"));
      fireEvent.play(video);
      vi.mocked(HTMLMediaElement.prototype.pause).mockClear();

      // `?clip=` from a link, Back or Forward: the pop-up opens without this view asking.
      rerender(<StreamTimeline {...props} selectedId="c003" />);
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    });

    it("stops the video, sound and all, while the page is hidden", async () => {
      const props = {
        jobId: "job_1",
        durationS: 360,
        candidates: OVERLAPPING_CANDIDATES,
        selectedId: null,
        onOpen: vi.fn(),
      };
      const view = render(
        <Activity mode="visible">
          <StreamTimeline {...props} />
        </Activity>,
      );
      await settle();
      const video = screen.getByTestId("vod-player-video");
      seekable(video);
      fireEvent.click(screen.getByTestId("player-play"));
      fireEvent.play(video);
      vi.mocked(HTMLMediaElement.prototype.pause).mockClear();

      view.rerender(
        <Activity mode="hidden">
          <StreamTimeline {...props} />
        </Activity>,
      );
      await settle();
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
      expect(screen.getByTestId("player-play").getAttribute("aria-label")).toBe(
        "Play",
      );
    });

    it("keeps a Play pressed while a seek is still on its way", async () => {
      renderTimeline();
      await settle();
      const video = screen.getByTestId("vod-player-video") as HTMLVideoElement;
      const state = seekable(video);
      const slider = playhead();

      fireEvent.keyDown(slider, { key: "End" });
      expect(video.currentTime).toBe(360);
      state.seeking = true; // that seek is still loading
      fireEvent.keyDown(slider, { key: "Home" });
      fireEvent.keyDown(slider, { key: " " });
      // Not yet: playing now would start at the end and lose the Play.
      expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();

      state.seeking = false;
      fireEvent.seeked(video);
      expect(video.currentTime).toBe(0);
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    });

    it("starts over when Play is pressed at the end", async () => {
      renderTimeline();
      await settle();
      const video = screen.getByTestId("vod-player-video") as HTMLVideoElement;
      seekable(video);
      const slider = playhead();

      fireEvent.keyDown(slider, { key: "End" });
      fireEvent.keyDown(slider, { key: " " });
      expect(slider.getAttribute("aria-valuenow")).toBe("0");
      expect(video.currentTime).toBe(0);
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    });

    it("tries Twitch again from the fallback line", async () => {
      useServer("pipeline");
      api.getCandidateMedia.mockImplementation(segmentMedia);
      twitch.load.mockRejectedValueOnce(new Error("blocked"));
      renderTimeline();
      await settle();
      expect(playerMode()).toBe("file");

      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await settle();
      expect(twitch.load).toHaveBeenCalledTimes(2);
      expect(playerMode()).toBe("twitch");
    });

    it("stops waiting for media that never answers, and can try again", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        api.getCandidateMedia.mockImplementation(() => new Promise(() => {}));
        renderTimeline();
        await settle();
        expect(playerMode()).toBe("pending");

        act(() => {
          vi.advanceTimersByTime(12_000);
        });
        await settle();
        expect(playerMode()).toBe("none");
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(playerMode()).toBe("pending");
      } finally {
        vi.useRealTimers();
      }
    });

    it("pauses at the start of a drag and plays on after it", async () => {
      renderTimeline();
      await settle();
      const video = screen.getByTestId("vod-player-video");
      Object.defineProperty(video, "readyState", { get: () => 4 });
      fireEvent.click(screen.getByTestId("player-play"));
      fireEvent.play(video);
      expect(screen.getByTestId("player-play").getAttribute("aria-label")).toBe(
        "Pause",
      );
      // The moment playing shows moving bars in the list.
      expect(
        within(screen.getByTestId("moment-list")).getByTestId("playing-bars"),
      ).toBeTruthy();

      const track = sizeTrack();
      vi.mocked(HTMLMediaElement.prototype.play).mockClear();
      fireEvent.pointerDown(track, { clientX: 20, pointerId: 1 });
      fireEvent.pointerMove(track, { clientX: 60, pointerId: 1 });
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
      fireEvent.pointerUp(track, { clientX: 60, pointerId: 1 });
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
      expect((video as HTMLVideoElement).currentTime).toBe(60);
    });
  });

  describe("placement", () => {
    /** Put the view's top and the track's bottom where a header above would leave them. */
    function layOut(viewTop: number, trackBottom: number) {
      screen.getByTestId("stream-timeline").getBoundingClientRect = () =>
        ({ top: viewTop }) as DOMRect;
      screen.getByTestId("scrub-track").getBoundingClientRect = () =>
        ({ bottom: trackBottom, left: 0, width: 360 }) as DOMRect;
    }

    /** Let the frame the view places itself in run. */
    async function nextFrame() {
      await act(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
    }

    it("scrolls once, when first shown, so the player and the track are on screen", async () => {
      const scrollBy = vi
        .spyOn(window, "scrollBy")
        .mockImplementation(() => {});
      const { rerender, props } = renderTimeline();
      layOut(600, 1200);
      await settle();
      await nextFrame();

      // jsdom's window is 768 px tall: the track's bottom needs 1200 + 12 − 768.
      expect(scrollBy).toHaveBeenCalledTimes(1);
      expect(scrollBy).toHaveBeenCalledWith({ top: 444, behavior: "smooth" });
      // Never again for this view, whatever happens on it.
      rerender(<StreamTimeline {...props} selectedId="c003" />);
      fireEvent.keyDown(playhead(), { key: "PageDown" });
      await settle();
      await nextFrame();
      expect(scrollBy).toHaveBeenCalledTimes(1);
      // No focus is taken.
      expect(document.activeElement).toBe(document.body);
    });

    it("jumps instead of gliding under reduced motion", async () => {
      const scrollBy = vi
        .spyOn(window, "scrollBy")
        .mockImplementation(() => {});
      const reduce = vi.fn((query: string) => ({
        matches: query.includes("reduce"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      vi.stubGlobal("matchMedia", reduce);
      try {
        renderTimeline();
        layOut(600, 1200);
        await settle();
        await nextFrame();
        expect(scrollBy).toHaveBeenCalledWith({ top: 444, behavior: "auto" });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("doesn't scroll when everything is already on screen", async () => {
      const scrollBy = vi
        .spyOn(window, "scrollBy")
        .mockImplementation(() => {});
      renderTimeline();
      layOut(120, 700);
      await settle();
      await nextFrame();
      expect(scrollBy).not.toHaveBeenCalled();
    });
  });

  describe("time read-out", () => {
    it("reads the time against what the track shows: the analyzed part, or the whole VOD", () => {
      renderTimeline({ analysisRange: { start_s: 100, end_s: 300 } });

      expect(screen.getByTestId("player-time").textContent).toBe("1:58 / 5:00");
      expect(playhead().getAttribute("aria-valuetext")).toMatch(
        /^1:58 in the analyzed part, 1:40 to 5:00, /,
      );

      fireEvent.click(screen.getByRole("radio", { name: "Whole VOD" }));
      expect(screen.getByTestId("player-time").textContent).toBe("1:58 / 6:00");
      expect(playhead().getAttribute("aria-valuetext")).toMatch(
        /^1:58 of 6:00, /,
      );
    });
  });

  describe("chat activity", () => {
    it("draws a quiet chat on a baseline and a chat with no data as hatched bands", () => {
      const chat: (number | null)[] = [
        ...Array(10).fill(2),
        ...Array(10).fill(null), // 100–200 s: the replay has no chat here
        ...Array(16).fill(0), // 200–360 s: measured, and quiet
      ];
      renderTimeline({ activity: { step_s: 10, chat, loudness: null } });

      const gaps = screen.getAllByTestId("chat-gap");
      expect(gaps).toHaveLength(1);
      expect(gaps[0].getAttribute("data-start-s")).toBe("100");
      expect(gaps[0].getAttribute("data-end-s")).toBe("200");
      expect(Number.parseFloat(gaps[0].style.left)).toBeCloseTo(
        (100 / 360) * 100,
        3,
      );
      // The quiet stretch is drawn, on the baseline.
      const paths = screen
        .getByTestId("activity-curve")
        .querySelectorAll('[data-activity="chat"]');
      expect(paths).toHaveLength(2);
      expect(paths[1].getAttribute("d")).toMatch(/^M555\.56 97 /);
      expect(
        screen.getByRole("list", { name: "Timeline legend" }).textContent,
      ).toContain("No chat data");
      expect(screen.getByTestId("activity-summary").textContent).toContain(
        "Chat has no data for 1:40 in one stretch: missing, not quiet.",
      );

      // Hovering the gap says so.
      const track = sizeTrack();
      fireEvent.pointerMove(track, { clientX: 180 });
      expect(screen.getByTestId("scrub-preview").textContent).toContain(
        "No chat data here",
      );
    });

    it("shows no gap for a chat measured everywhere, even a quiet one", () => {
      renderTimeline({
        activity: { step_s: 10, chat: Array(36).fill(0), loudness: null },
      });

      expect(screen.queryAllByTestId("chat-gap")).toHaveLength(0);
      expect(
        screen.getByRole("list", { name: "Timeline legend" }).textContent,
      ).not.toContain("No chat data");
      expect(
        screen
          .getByTestId("activity-curve")
          .querySelectorAll('[data-activity="chat"]'),
      ).toHaveLength(1);
    });
  });
});
