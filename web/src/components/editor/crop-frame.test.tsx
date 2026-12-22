// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Rect } from "@/lib/api/types";
import { facecamBoxShape, type SourceSize } from "@/lib/crop";

import { CropFrame, describeBox, type CropBoxSpec } from "./crop-frame";

const SOURCE: SourceSize = { width: 1920, height: 1080 };

const MAIN: CropBoxSpec = {
  id: "main",
  label: "Content",
  rect: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
  // A square normalized box, so resizing by hand is easy to predict.
  shape: { kind: "locked", ratio: 1 },
};

const FACE: CropBoxSpec = {
  id: "facecam",
  label: "Facecam",
  rect: { x: 0.05, y: 0.55, w: 0.25, h: 0.3 },
  shape: facecamBoxShape(SOURCE),
};

beforeEach(() => {
  // jsdom has no media playback; the follower copy may try to play along.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
    Promise.resolve(),
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderFrame(overrides: Partial<Parameters<typeof CropFrame>[0]> = {}) {
  const onChange = vi.fn();
  const view = render(
    <CropFrame
      lead={null}
      src={null}
      source={SOURCE}
      boxes={[MAIN, FACE]}
      onChange={onChange}
      {...overrides}
    />,
  );
  return { ...view, onChange };
}

/** Give the frame a 1000×500 box at the origin, so 100 px is 10 % across it. */
function sizeFrame(): HTMLElement {
  const frame = screen.getByTestId("crop-frame");
  frame.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 1000,
      height: 500,
      right: 1000,
      bottom: 500,
    }) as DOMRect;
  return frame;
}

const box = (id: CropBoxSpec["id"]) => screen.getByTestId(`crop-box-${id}`);
const handles = (id: CropBoxSpec["id"]) =>
  screen
    .getByTestId("crop-frame")
    .querySelector(`[data-crop-handles="${id}"]`) as HTMLElement;
const corner = (id: CropBoxSpec["id"], at: string) =>
  handles(id).querySelector(`[data-corner="${at}"]`) as HTMLElement;

function down(
  element: HTMLElement,
  clientX: number,
  clientY: number,
  pointerId = 1,
) {
  fireEvent.pointerDown(element, {
    button: 0,
    pointerType: "mouse",
    pointerId,
    clientX,
    clientY,
  });
}

function move(
  element: HTMLElement,
  clientX: number,
  clientY: number,
  pointerId = 1,
) {
  fireEvent.pointerMove(element, { pointerId, clientX, clientY });
}

function up(element: HTMLElement, pointerId = 1) {
  fireEvent.pointerUp(element, { pointerId });
}

/** The last rect `onChange` was called with for `id`, field by field. */
function lastRect(
  onChange: ReturnType<typeof vi.fn>,
  id: CropBoxSpec["id"],
  expected: Rect,
) {
  const call = onChange.mock.calls.at(-1);
  expect(call?.[0]).toBe(id);
  for (const field of ["x", "y", "w", "h"] as const) {
    expect(call?.[1][field]).toBeCloseTo(expected[field], 6);
  }
}

describe("describeBox", () => {
  it("spells out a box in whole percents, rounding each side", () => {
    expect(
      describeBox("Content", { x: 0.274, y: 0.004, w: 0.494, h: 0.996 }),
    ).toBe(
      "Content box: 27% from the left, 0% from the top, 49% wide, 100% tall.",
    );
  });

  it("describes a zero-size box at the origin as all zeros", () => {
    expect(describeBox("Facecam", { x: 0, y: 0, w: 0, h: 0 })).toBe(
      "Facecam box: 0% from the left, 0% from the top, 0% wide, 0% tall.",
    );
  });

  it("describes a full-frame box as 100% across", () => {
    expect(describeBox("Content", { x: 0, y: 0, w: 1, h: 1 })).toBe(
      "Content box: 0% from the left, 0% from the top, 100% wide, 100% tall.",
    );
  });
});

describe("CropFrame", () => {
  it("draws each box where its rect puts it, labelled, over a dimmed frame", () => {
    const { container } = renderFrame();
    const frame = screen.getByTestId("crop-frame");
    const main = within(frame).getByRole("group", { name: "Content box" });
    const facecam = within(frame).getByRole("group", { name: "Facecam box" });
    expect(main.style.left).toBe("20%");
    expect(main.style.top).toBe("20%");
    expect(main.style.width).toBe("40%");
    expect(main.style.height).toBe("40%");
    expect(facecam.style.left).toBe("5%");
    expect(facecam.style.top).toBe("55%");

    // The hint a screen reader is pointed at explains pointer and keys.
    const hint = document.getElementById(
      main.getAttribute("aria-describedby")!,
    );
    expect(hint?.textContent).toContain("Drag to move");
    expect(screen.getByRole("status").textContent).toBe("");

    // The dimming mask cuts out exactly the boxes.
    const holes = [...container.querySelectorAll("mask rect")].slice(1);
    expect(
      holes.map((rect) => [
        rect.getAttribute("x"),
        rect.getAttribute("y"),
        rect.getAttribute("width"),
        rect.getAttribute("height"),
      ]),
    ).toEqual([
      ["0.2", "0.2", "0.4", "0.4"],
      ["0.05", "0.55", "0.25", "0.3"],
    ]);

    // Each box has its four corner handles.
    for (const id of ["main", "facecam"] as const) {
      expect(handles(id).querySelectorAll("[data-corner]")).toHaveLength(4);
    }
  });

  it.each([
    [null, 16 / 9],
    [{ width: 1920, height: 1080 }, 16 / 9],
    [{ width: 360, height: 640 }, 0.5625],
    [{ width: 1, height: 3 }, 1 / 3],
    [{ width: 3, height: 1 }, 3],
  ])("takes the frame's shape from the source: %o -> %s", (source, aspect) => {
    renderFrame({ source: source as SourceSize | null, boxes: [MAIN] });
    // jsdom serialises the ratio as "1.77778 / 1"; read the number back.
    const shown = screen.getByTestId("crop-frame").style.aspectRatio;
    expect(Number.parseFloat(shown)).toBeCloseTo(aspect, 4);
  });

  it("falls back to 16:9 for a zero-size source instead of dividing by zero", () => {
    renderFrame({ source: { width: 0, height: 0 }, boxes: [MAIN] });
    const shown = screen.getByTestId("crop-frame").style.aspectRatio;
    expect(Number.parseFloat(shown)).toBeCloseTo(16 / 9, 4);
  });

  it("renders no boxes (but the hint) when the layout has none", () => {
    renderFrame({ boxes: [] });
    expect(screen.queryByTestId("crop-box-main")).toBeNull();
    expect(screen.queryByTestId("crop-box-facecam")).toBeNull();
    expect(screen.getByText(/Arrow keys move the box/)).toBeTruthy();
  });

  it("shows a placeholder while pending, and a plain dark frame when unavailable", () => {
    const { rerender, onChange } = renderFrame({ pending: true });
    expect(screen.getByTestId("crop-frame-loading")).toBeTruthy();
    expect(screen.getByTestId("crop-frame").querySelector("video")).toBeNull();
    // The boxes are there either way.
    expect(box("main")).toBeTruthy();

    rerender(
      <CropFrame
        lead={null}
        src={null}
        pending={false}
        source={SOURCE}
        boxes={[MAIN]}
        onChange={onChange}
      />,
    );
    expect(screen.queryByTestId("crop-frame-loading")).toBeNull();
    expect(screen.getByTestId("crop-frame").querySelector("video")).toBeNull();
  });

  it("shows the preview until it has a frame, and again when the preview changes", () => {
    const lead = document.createElement("video");
    const { rerender, onChange } = renderFrame({ lead, src: "/a.mp4" });
    const frame = screen.getByTestId("crop-frame");
    const follower = frame.querySelector("video");
    expect(follower?.getAttribute("src")).toBe("/a.mp4");
    expect(within(frame).getByTestId("crop-frame-loading")).toBeTruthy();

    fireEvent.loadedData(follower!);
    expect(within(frame).queryByTestId("crop-frame-loading")).toBeNull();

    rerender(
      <CropFrame
        lead={lead}
        src="/b.mp4"
        source={SOURCE}
        boxes={[MAIN]}
        onChange={onChange}
      />,
    );
    expect(within(frame).getByTestId("crop-frame-loading")).toBeTruthy();
    fireEvent.loadedData(frame.querySelector("video")!);
    expect(within(frame).queryByTestId("crop-frame-loading")).toBeNull();
  });

  it("shows no video and no placeholder when there is a src but no lead video", () => {
    renderFrame({ src: "/a.mp4", lead: null });
    const frame = screen.getByTestId("crop-frame");
    expect(frame.querySelector("video")).toBeNull();
    expect(within(frame).queryByTestId("crop-frame-loading")).toBeNull();
    expect(box("main")).toBeTruthy();
  });
});

describe("dragging a box by its body", () => {
  it("moves the box with the pointer, measured from where the drag began", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const main = box("main");
    down(main, 200, 100);
    move(main, 300, 150);
    lastRect(onChange, "main", { x: 0.3, y: 0.3, w: 0.4, h: 0.4 });
    // A second move still counts from the drag's start, not cumulatively.
    move(main, 400, 200);
    lastRect(onChange, "main", { x: 0.4, y: 0.4, w: 0.4, h: 0.4 });
    up(main);
    // After pointer-up the drag is over.
    move(main, 500, 250);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("stops the box at the frame's edges instead of letting it leave", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const main = box("main");
    down(main, 200, 100);
    move(main, -500, -400);
    lastRect(onChange, "main", { x: 0, y: 0, w: 0.4, h: 0.4 });
    up(main);

    down(main, 200, 100, 2);
    move(main, 5000, 5000, 2);
    lastRect(onChange, "main", { x: 0.6, y: 0.6, w: 0.4, h: 0.4 });
    up(main, 2);
  });

  it("ignores a right mouse button and moves from another pointer", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const main = box("main");
    fireEvent.pointerDown(main, {
      button: 2,
      pointerType: "mouse",
      pointerId: 9,
      clientX: 200,
      clientY: 100,
    });
    move(main, 300, 100, 9);
    expect(onChange).not.toHaveBeenCalled();

    down(main, 200, 100, 1);
    move(main, 300, 100, 2);
    expect(onChange).not.toHaveBeenCalled();
    // Releasing the other pointer does not end this drag.
    up(main, 2);
    move(main, 300, 100, 1);
    lastRect(onChange, "main", { x: 0.3, y: 0.2, w: 0.4, h: 0.4 });
    up(main, 1);
  });

  it("ends the drag on pointer cancel as well as on release", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const main = box("main");
    down(main, 200, 100);
    move(main, 300, 100);
    fireEvent.pointerCancel(main, { pointerId: 1 });
    move(main, 400, 100);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("does not move when the frame has no size yet (jsdom's zero box)", () => {
    const { onChange } = renderFrame();
    const main = box("main");
    down(main, 500, 300);
    move(main, 600, 300);
    // No rect to measure against: the box reports itself unchanged, no crash.
    lastRect(onChange, "main", MAIN.rect);
    up(main);
  });

  it("routes each box's drag to its own callback id", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const facecam = box("facecam");
    down(facecam, 50, 275);
    move(facecam, 150, 275);
    lastRect(onChange, "facecam", { x: 0.15, y: 0.55, w: 0.25, h: 0.3 });
    up(facecam);
  });
});

describe("resizing a box by a corner", () => {
  it("grows a locked box from the opposite corner, which stays put", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const se = corner("main", "se");
    down(se, 600, 300);
    move(se, 700, 300);
    lastRect(onChange, "main", { x: 0.2, y: 0.2, w: 0.5, h: 0.5 });
    up(se);
  });

  it("holds the bottom-right corner still when the top-left is dragged", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const nw = corner("main", "nw");
    down(nw, 200, 100);
    move(nw, 100, 100);
    lastRect(onChange, "main", { x: 0.1, y: 0.1, w: 0.5, h: 0.5 });
    up(nw);
  });

  it("stops a resize at the frame's far edge", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const se = corner("main", "se");
    down(se, 600, 300);
    move(se, 5000, 5000);
    lastRect(onChange, "main", { x: 0.2, y: 0.2, w: 0.8, h: 0.8 });
    up(se);
  });

  it("shrinks no further than the minimum size, even dragged past the anchor", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const se = corner("main", "se");
    down(se, 600, 300);
    move(se, 100, 50);
    lastRect(onChange, "main", { x: 0.2, y: 0.2, w: 0.05, h: 0.05 });
    up(se);
  });

  it("keeps a free facecam box within its widest and tallest shapes", () => {
    const { onChange } = renderFrame();
    sizeFrame();
    const se = corner("facecam", "se");
    // Dragging far right gives up width past the 3:1 pixel-aspect limit.
    down(se, 300, 425);
    move(se, 1000, 375);
    lastRect(onChange, "facecam", { x: 0.05, y: 0.55, w: 0.3375, h: 0.2 });
    up(se);

    // Dragging far down gives up height past the 1:2 limit.
    down(se, 300, 425, 2);
    move(se, 150, 500, 2);
    lastRect(onChange, "facecam", {
      x: 0.05,
      y: 0.55,
      w: 0.1,
      h: 0.1 / 0.28125,
    });
    up(se, 2);
  });

  it("raises the focused box's handles above the other box's", () => {
    renderFrame();
    expect(handles("main").className).toContain("z-30");
    expect(handles("facecam").className).toContain("z-30");

    fireEvent.focus(box("facecam"));
    expect(handles("facecam").className).toContain("z-40");
    expect(handles("main").className).toContain("z-30");

    fireEvent.blur(box("facecam"));
    expect(handles("facecam").className).not.toContain("z-40");

    // Grabbing a box focuses it too, so its handles rise while it drags.
    sizeFrame();
    down(box("main"), 200, 100);
    expect(document.activeElement).toBe(box("main"));
    expect(handles("main").className).toContain("z-40");
    up(box("main"));
  });
});

describe("keyboard control of a box", () => {
  it("moves by 1%, by 5% with Shift, and announces where the box landed", () => {
    const { onChange } = renderFrame();
    const main = box("main");
    fireEvent.keyDown(main, { key: "ArrowRight" });
    lastRect(onChange, "main", { x: 0.21, y: 0.2, w: 0.4, h: 0.4 });
    expect(screen.getByRole("status").textContent).toBe(
      "Content box: 21% from the left, 20% from the top, 40% wide, 40% tall.",
    );
    fireEvent.keyDown(main, { key: "ArrowUp", shiftKey: true });
    lastRect(onChange, "main", { x: 0.2, y: 0.15, w: 0.4, h: 0.4 });
    fireEvent.keyDown(main, { key: "ArrowDown" });
    lastRect(onChange, "main", { x: 0.2, y: 0.21, w: 0.4, h: 0.4 });
    fireEvent.keyDown(main, { key: "ArrowLeft" });
    lastRect(onChange, "main", { x: 0.19, y: 0.2, w: 0.4, h: 0.4 });
  });

  it("stays put at the frame's corner when nudged past it", () => {
    const cornered: CropBoxSpec = {
      ...MAIN,
      rect: { x: 0, y: 0.6, w: 0.4, h: 0.4 },
    };
    const { onChange } = renderFrame({ boxes: [cornered] });
    const main = box("main");
    fireEvent.keyDown(main, { key: "ArrowLeft" });
    lastRect(onChange, "main", cornered.rect);
    fireEvent.keyDown(main, { key: "ArrowDown" });
    lastRect(onChange, "main", cornered.rect);
    expect(screen.getByRole("status").textContent).toBe(
      "Content box: 0% from the left, 60% from the top, 40% wide, 40% tall.",
    );
  });

  it("grows and shrinks around the centre with + and −", () => {
    const { onChange } = renderFrame();
    const main = box("main");
    fireEvent.keyDown(main, { key: "+" });
    lastRect(onChange, "main", { x: 0.19, y: 0.19, w: 0.42, h: 0.42 });
    fireEvent.keyDown(main, { key: "-" });
    lastRect(onChange, "main", {
      x: 0.4 - 0.4 / 1.05 / 2,
      y: 0.4 - 0.4 / 1.05 / 2,
      w: 0.4 / 1.05,
      h: 0.4 / 1.05,
    });
  });

  it("ignores other keys and arrows held with Ctrl, Alt or Meta", () => {
    const { onChange } = renderFrame();
    const main = box("main");
    for (const init of [
      { key: "a" },
      { key: "Tab" },
      { key: " " },
      { key: "ArrowRight", ctrlKey: true },
      { key: "ArrowRight", altKey: true },
      { key: "ArrowRight", metaKey: true },
      { key: "+", ctrlKey: true },
    ]) {
      fireEvent.keyDown(main, init);
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("");
  });
});
