// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ClipTimeline as ClipTimelineData } from "@/lib/api/types";
import type { TrimBounds } from "@/lib/trim";

import { ClipTimeline, type ClipTimelineProps } from "./clip-timeline";
import { FRAME_S } from "./geometry";

const api = vi.hoisted(() => ({
  getClipTimeline: vi.fn(),
  resolveUrl: vi.fn((url: string) => `http://api.test${url}`),
}));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 30,
  getApiClient: () => api,
}));

const BOUNDS: TrimBounds = { minStartS: 88, maxEndS: 178, maxDurationS: 90 };

function timeline(
  startS: number,
  endS: number,
  overrides: Partial<ClipTimelineData> = {},
): ClipTimelineData {
  const points = Math.ceil(endS - startS);
  return {
    status: "ready",
    message: null,
    start_s: startS,
    end_s: endS,
    step_s: 1,
    waveform: Array.from({ length: points }, (_, i) => (i % 5) / 5),
    chat: Array.from({ length: points }, (_, i) => (i === 10 ? null : i % 7)),
    filmstrip: {
      status: "ready",
      url: "/api/v1/media/m_sprite",
      frame_count: 3,
      frame_times_s: [0, 1, 2].map(
        (k) => startS + ((k + 0.5) * (endS - startS)) / 3,
      ),
      tile_width: 160,
      tile_height: 90,
      reason: null,
      message: null,
    },
    ...overrides,
  };
}

function props(overrides: Partial<ClipTimelineProps> = {}): ClipTimelineProps {
  return {
    jobId: "job_1",
    candidateId: "c001",
    clip: { rank: 1, title: "Hype chat surge", start_s: 118, end_s: 148 },
    vodDurationS: 360,
    reach: BOUNDS,
    requestReady: true,
    trim: { startS: 118, endS: 148 },
    bounds: BOUNDS,
    locked: false,
    lockMessage: "Loading media limits… Trimming unlocks when they arrive.",
    statusId: "trim-status",
    validationError: null,
    playable: true,
    playing: false,
    playheadS: 118,
    lead: null,
    mediaStartS: 88,
    onTrim: vi.fn(),
    onSeek: vi.fn(),
    onTogglePlay: vi.fn(),
    ...overrides,
  };
}

function handle(edge: "start" | "end"): HTMLElement {
  return screen.getByRole("slider", {
    name: edge === "start" ? "Clip start" : "Clip end",
  });
}

/** The lanes' zoom, and the x of a VOD time on them (jsdom puts the lanes at x = 0). */
function lanes() {
  const element = document.querySelector("[data-px-per-s]") as HTMLElement;
  const pxPerS = Number(element.getAttribute("data-px-per-s"));
  const startS = Number(
    screen
      .getByRole("slider", { name: "Playhead" })
      .getAttribute("aria-valuemin"),
  );
  return { pxPerS, x: (timeS: number) => (timeS - startS) * pxPerS };
}

describe("ClipTimeline", () => {
  beforeEach(() => {
    api.getClipTimeline.mockImplementation(
      async (
        _jobId: string,
        _candidateId: string,
        request?: { start_s?: number; end_s?: number },
      ) => timeline(request?.start_s ?? 88, request?.end_s ?? 178),
    );
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("asks for the trim handles' reach and lays out from the span served", async () => {
    // The server cut the span (§ 6.8): the lanes follow what it served, not the request.
    api.getClipTimeline.mockResolvedValue(timeline(100, 170));
    render(<ClipTimeline {...props()} />);

    expect(api.getClipTimeline).toHaveBeenCalledWith("job_1", "c001", {
      start_s: 88,
      end_s: 178,
    });
    const ruler = screen.getByRole("slider", { name: "Playhead" });
    await vi.waitFor(() =>
      expect(ruler.getAttribute("aria-valuemin")).toBe("100"),
    );
    expect(ruler.getAttribute("aria-valuemax")).toBe("170");
    // The handles can't leave the lanes, even where the export bounds reach further.
    expect(handle("start").getAttribute("aria-valuemin")).toBe("100");
    expect(handle("end").getAttribute("aria-valuemax")).toBe("170");

    const filmstrip = screen.getByTestId("timeline-filmstrip");
    expect(filmstrip.getAttribute("data-status")).toBe("ready");
    const tiles = filmstrip.querySelectorAll<HTMLElement>(
      "[style*='background-image']",
    );
    expect(tiles.length).toBeGreaterThanOrEqual(3);
    expect(tiles[0].style.backgroundImage).toContain(
      "http://api.test/api/v1/media/m_sprite",
    );
    // Tile 2 of the sprite, 48 px high: 2 × 85.33 px in.
    expect(tiles[tiles.length - 1].style.backgroundPosition).toMatch(
      /^-170\.6\d*px/,
    );

    // The waveform, and the chat lane with a gap where a point wasn't measured.
    expect(
      screen.getByTestId("timeline-waveform").querySelectorAll("path"),
    ).toHaveLength(1);
    expect(
      screen.getByTestId("timeline-chat").querySelectorAll("path"),
    ).toHaveLength(2);
    // The clip's chip, and its original edges marked on the ruler.
    expect(screen.getByTestId("timeline-clip-chip").textContent).toBe(
      "#1 Hype chat surge",
    );
    expect(screen.getAllByTestId("timeline-original-edge")).toHaveLength(2);
  });

  it("waits for the media answer, then asks for the server's default span", async () => {
    const { rerender } = render(
      <ClipTimeline {...props({ reach: null, requestReady: false })} />,
    );
    expect(api.getClipTimeline).not.toHaveBeenCalled();
    expect(
      screen.getByTestId("timeline-filmstrip").getAttribute("data-status"),
    ).toBe("loading");

    rerender(<ClipTimeline {...props({ reach: null, requestReady: true })} />);
    await vi.waitFor(() =>
      expect(api.getClipTimeline).toHaveBeenCalledWith(
        "job_1",
        "c001",
        undefined,
      ),
    );
  });

  it("shows placeholder tiles while the filmstrip is prepared, polling until it's ready", async () => {
    const preparing = timeline(88, 178);
    preparing.filmstrip = {
      ...preparing.filmstrip,
      status: "preparing",
      url: null,
    };
    // Hold the second answer, so the preparing state can be seen.
    let release: (() => void) | null = null;
    api.getClipTimeline.mockResolvedValueOnce(preparing).mockImplementation(
      () =>
        new Promise<ClipTimelineData>((resolve) => {
          release = () => resolve(timeline(88, 178));
        }),
    );
    render(<ClipTimeline {...props()} />);

    const filmstrip = screen.getByTestId("timeline-filmstrip");
    await vi.waitFor(() =>
      expect(filmstrip.getAttribute("data-status")).toBe("preparing"),
    );
    const placeholders = within(filmstrip).getByTestId(
      "filmstrip-placeholders",
    );
    expect(placeholders.children).toHaveLength(3);
    // The other lanes don't wait for the frames.
    expect(
      screen.getByTestId("timeline-waveform").querySelector("path"),
    ).not.toBeNull();

    // It polls while preparing.
    await vi.waitFor(() => expect(release).not.toBeNull());
    release!();
    await vi.waitFor(() =>
      expect(filmstrip.getAttribute("data-status")).toBe("ready"),
    );
    expect(
      within(filmstrip).queryByTestId("filmstrip-placeholders"),
    ).toBeNull();
    expect(api.getClipTimeline).toHaveBeenCalledTimes(2);
  });

  it("says quietly why there are no frames and keeps the waveform and chat", async () => {
    api.getClipTimeline.mockResolvedValue(
      timeline(88, 178, {
        filmstrip: {
          status: "unavailable",
          url: null,
          frame_count: 0,
          frame_times_s: [],
          tile_width: null,
          tile_height: null,
          reason: "source_unavailable",
          message: "Preview isn't available: Twitch doesn't offer this video.",
        },
      }),
    );
    const onTrim = vi.fn();
    render(<ClipTimeline {...props({ onTrim })} />);

    expect((await screen.findByTestId("filmstrip-note")).textContent).toBe(
      "Preview isn't available: Twitch doesn't offer this video.",
    );
    expect(
      screen.getByTestId("timeline-waveform").querySelector("path"),
    ).not.toBeNull();
    expect(
      screen.getByTestId("timeline-chat").querySelectorAll("path").length,
    ).toBeGreaterThan(0);
    // The handles still trim.
    fireEvent.keyDown(handle("end"), { key: "ArrowLeft", shiftKey: true });
    expect(onTrim).toHaveBeenCalledWith({ startS: 118, endS: 147 });
  });

  it("says which lanes are empty", async () => {
    api.getClipTimeline.mockResolvedValue(
      timeline(88, 178, { waveform: null, chat: null }),
    );
    render(<ClipTimeline {...props()} />);
    expect(await screen.findByText("No audio")).toBeTruthy();
    expect(screen.getByText("No chat replay")).toBeTruthy();
  });

  it("shows a failed request's message where the frames would be", async () => {
    const { ApiRequestError } = await import("@/lib/api/client");
    api.getClipTimeline.mockRejectedValue(
      new ApiRequestError(404, {
        code: "not_found",
        message: "This server has no clip timeline.",
        details: null,
      }),
    );
    const onTrim = vi.fn();
    render(<ClipTimeline {...props({ onTrim })} />);
    expect((await screen.findByTestId("filmstrip-note")).textContent).toBe(
      "This server has no clip timeline.",
    );
    // Trimming doesn't need the lanes.
    fireEvent.keyDown(handle("start"), { key: "ArrowLeft" });
    expect(onTrim).toHaveBeenCalledWith({ startS: 117.9, endS: 148 });
  });

  it("reads the time from the trimmed start and the trimmed length", () => {
    render(<ClipTimeline {...props({ playheadS: 130.4 })} />);
    expect(screen.getByTestId("timeline-time").textContent).toBe(
      "00:12.40 / 00:30.00",
    );
  });

  it("moves the edges from their handles' keys and seeks to the moved edge", () => {
    const onTrim = vi.fn();
    const onSeek = vi.fn();
    render(<ClipTimeline {...props({ onTrim, onSeek })} />);

    fireEvent.keyDown(handle("start"), { key: "ArrowLeft" });
    expect(onTrim).toHaveBeenLastCalledWith({ startS: 117.9, endS: 148 });
    expect(onSeek).toHaveBeenLastCalledWith(117.9);

    fireEvent.keyDown(handle("end"), { key: "ArrowRight", shiftKey: true });
    expect(onTrim).toHaveBeenLastCalledWith({ startS: 118, endS: 149 });

    fireEvent.keyDown(handle("start"), { key: "Home" });
    expect(onTrim).toHaveBeenLastCalledWith({ startS: 88, endS: 148 });
    fireEvent.keyDown(handle("end"), { key: "End" });
    expect(onTrim).toHaveBeenLastCalledWith({ startS: 118, endS: 178 });

    expect(handle("start").getAttribute("aria-valuetext")).toBe("1:58.0");
    expect(handle("end").getAttribute("aria-valuemin")).toBe("118.5");
  });

  it("drags an edge to tenths with a time bubble, and snaps it onto the clip's own edge", () => {
    const onTrim = vi.fn();
    const onSeek = vi.fn();
    render(
      <ClipTimeline
        {...props({
          clip: { rank: 1, title: "Hype", start_s: 118.37, end_s: 148 },
          trim: { startS: 110.4, endS: 148 },
          onTrim,
          onSeek,
        })}
      />,
    );
    const { x, pxPerS } = lanes();
    expect(pxPerS).toBeGreaterThan(0);

    const end = handle("end");
    fireEvent.pointerDown(end, {
      button: 0,
      pointerType: "mouse",
      pointerId: 1,
      clientX: x(148),
    });
    fireEvent.pointerMove(end, { pointerId: 1, clientX: x(152.34) });
    expect(screen.getByTestId("trim-range").getAttribute("data-dragging")).toBe(
      "end",
    );
    expect(within(end).getByText("2:32.3")).toBeTruthy();
    expect(onSeek).toHaveBeenLastCalledWith(152.3);
    expect(onTrim).not.toHaveBeenCalled();
    fireEvent.pointerUp(end, { pointerId: 1, clientX: x(152.34) });
    expect(onTrim).toHaveBeenCalledWith({ startS: 110.4, endS: 152.3 });
    expect(screen.getByTestId("trim-range").getAttribute("data-dragging")).toBe(
      null,
    );

    // Near the clip's original start (118.37 s), the start snaps onto it exactly.
    const start = handle("start");
    fireEvent.pointerDown(start, {
      button: 0,
      pointerType: "touch",
      pointerId: 2,
      clientX: x(110.4),
    });
    fireEvent.pointerMove(start, { pointerId: 2, clientX: x(118.1) });
    fireEvent.pointerUp(start, { pointerId: 2, clientX: x(118.1) });
    expect(onTrim).toHaveBeenLastCalledWith({ startS: 118.37, endS: 148 });
  });

  it("doesn't drag or step a locked handle, and says why", () => {
    const onTrim = vi.fn();
    render(<ClipTimeline {...props({ locked: true, onTrim })} />);
    const start = handle("start");
    expect(start.getAttribute("aria-disabled")).toBe("true");
    expect(start.getAttribute("aria-describedby")).toBe("trim-status");
    expect(screen.getByRole("status").id).toBe("trim-status");

    fireEvent.pointerDown(start, {
      button: 0,
      pointerType: "mouse",
      pointerId: 1,
      clientX: 10,
    });
    fireEvent.pointerMove(start, { pointerId: 1, clientX: 200 });
    fireEvent.pointerUp(start, { pointerId: 1, clientX: 200 });
    fireEvent.keyDown(start, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "i" });
    fireEvent.click(
      screen.getByRole("button", { name: "Set start to playhead" }),
    );
    expect(onTrim).not.toHaveBeenCalled();
  });

  it("scrubs the playhead from the ruler and with a tap on the lanes", () => {
    const onSeek = vi.fn();
    render(<ClipTimeline {...props({ onSeek })} />);
    const { x } = lanes();
    // x is rounded to the lanes' zoom, so compare to a hundredth of a second.
    const lastSeek = () => onSeek.mock.lastCall?.[0] as number;

    const ruler = screen.getByRole("slider", { name: "Playhead" });
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerType: "touch",
      pointerId: 1,
      clientX: x(100),
    });
    expect(lastSeek()).toBeCloseTo(100, 2);
    fireEvent.pointerMove(ruler, { pointerId: 1, clientX: x(120) });
    expect(lastSeek()).toBeCloseTo(120, 2);
    fireEvent.pointerUp(ruler, { pointerId: 1, clientX: x(120) });

    // A finger on the lanes scrolls them; only a tap moves the playhead.
    const track = screen.getByTestId("timeline-lanes");
    onSeek.mockClear();
    fireEvent.pointerDown(track, {
      button: 0,
      pointerType: "touch",
      pointerId: 2,
      clientX: x(130),
    });
    fireEvent.pointerMove(track, { pointerId: 2, clientX: x(160) });
    fireEvent.pointerCancel(track, { pointerId: 2 });
    expect(onSeek).not.toHaveBeenCalled();
    fireEvent.pointerDown(track, {
      button: 0,
      pointerType: "touch",
      pointerId: 3,
      clientX: x(130),
    });
    fireEvent.pointerUp(track, { pointerId: 3, clientX: x(130) });
    expect(lastSeek()).toBeCloseTo(130, 2);

    // A mouse drags it anywhere, clamped to the span.
    fireEvent.pointerDown(track, {
      button: 0,
      pointerType: "mouse",
      pointerId: 4,
      clientX: x(140),
    });
    fireEvent.pointerMove(track, { pointerId: 4, clientX: x(500) });
    expect(lastSeek()).toBeCloseTo(178, 2);
    fireEvent.pointerUp(track, { pointerId: 4 });

    fireEvent.keyDown(ruler, { key: "End" });
    expect(lastSeek()).toBeCloseTo(178, 2);
  });

  it("zooms with the slider and the buttons, and Fit shows the whole span", () => {
    render(<ClipTimeline {...props()} />);
    const fit = lanes().pxPerS;
    const zoomOut = screen.getByRole("button", { name: "Zoom out" });
    expect((zoomOut as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByRole("slider", { name: "Zoom" }), {
      target: { value: "500" },
    });
    const zoomed = lanes().pxPerS;
    expect(zoomed).toBeGreaterThan(fit * 2);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(lanes().pxPerS).toBeGreaterThan(zoomed);

    fireEvent.click(screen.getByRole("button", { name: "Fit" }));
    expect(lanes().pxPerS).toBeCloseTo(fit, 2);
  });

  describe("keys", () => {
    it("plays with Space, but not from a button, a field or with a modifier", () => {
      const onTogglePlay = vi.fn();
      render(<ClipTimeline {...props({ onTogglePlay })} />);

      fireEvent.keyDown(document.body, { key: " " });
      expect(onTogglePlay).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(screen.getByRole("button", { name: "Fit" }), {
        key: " ",
      });
      fireEvent.keyDown(screen.getByRole("slider", { name: "Zoom" }), {
        key: " ",
      });
      fireEvent.keyDown(document.body, { key: " ", ctrlKey: true });
      expect(onTogglePlay).toHaveBeenCalledTimes(1);

      // A trim handle isn't a field: Space plays from there too.
      fireEvent.keyDown(handle("end"), { key: " " });
      expect(onTogglePlay).toHaveBeenCalledTimes(2);
    });

    it("doesn't play without a playable preview", () => {
      const onTogglePlay = vi.fn();
      render(<ClipTimeline {...props({ onTogglePlay, playable: false })} />);
      fireEvent.keyDown(document.body, { key: " " });
      expect(onTogglePlay).not.toHaveBeenCalled();
      expect(
        (
          screen.getByRole("button", {
            name: "Play selection",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
    });

    it("steps the playhead a frame with ←/→ and a second with Shift", () => {
      const onSeek = vi.fn();
      render(<ClipTimeline {...props({ onSeek, playheadS: 120 })} />);
      fireEvent.keyDown(document.body, { key: "ArrowRight" });
      expect(onSeek).toHaveBeenLastCalledWith(120 + FRAME_S);
      fireEvent.keyDown(document.body, { key: "ArrowLeft", shiftKey: true });
      expect(onSeek).toHaveBeenLastCalledWith(119);
    });

    it("follows the lead video while it plays", () => {
      const onSeek = vi.fn();
      const lead = { currentTime: 40.5 } as HTMLVideoElement;
      render(
        <ClipTimeline
          {...props({ onSeek, playheadS: 120, playing: true, lead })}
        />,
      );
      fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
      expect(onSeek).toHaveBeenLastCalledWith(129.5);
    });

    it("sets the start with I and the end with O at the playhead", () => {
      const onTrim = vi.fn();
      const { rerender } = render(
        <ClipTimeline {...props({ onTrim, playheadS: 125.04 })} />,
      );
      fireEvent.keyDown(document.body, { key: "i" });
      expect(onTrim).toHaveBeenLastCalledWith({ startS: 125, endS: 148 });

      rerender(<ClipTimeline {...props({ onTrim, playheadS: 140.36 })} />);
      fireEvent.keyDown(document.body, { key: "O" });
      expect(onTrim).toHaveBeenLastCalledWith({ startS: 118, endS: 140.4 });

      rerender(<ClipTimeline {...props({ onTrim, playheadS: 100 })} />);
      fireEvent.click(
        screen.getByRole("button", { name: "Set start to playhead" }),
      );
      expect(onTrim).toHaveBeenLastCalledWith({ startS: 100, endS: 148 });
    });

    it("leaves keys typed in a field alone", () => {
      const onTrim = vi.fn();
      const onSeek = vi.fn();
      render(
        <>
          <input aria-label="Notes" />
          <ClipTimeline {...props({ onTrim, onSeek, playheadS: 125 })} />
        </>,
      );
      const field = screen.getByRole("textbox", { name: "Notes" });
      for (const key of ["i", "o", "ArrowLeft", "ArrowRight", " "]) {
        fireEvent.keyDown(field, { key });
      }
      expect(onTrim).not.toHaveBeenCalled();
      expect(onSeek).not.toHaveBeenCalled();
    });

    it("stops listening when the timeline goes away", () => {
      const onTogglePlay = vi.fn();
      const { unmount } = render(<ClipTimeline {...props({ onTogglePlay })} />);
      unmount();
      fireEvent.keyDown(document.body, { key: " " });
      expect(onTogglePlay).not.toHaveBeenCalled();
    });
  });

  it("shows a trim the export would refuse", () => {
    render(
      <ClipTimeline
        {...props({
          validationError: "Clips must be at least 0.5 seconds long.",
        })}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "Clips must be at least 0.5 seconds long.",
    );
  });
});
