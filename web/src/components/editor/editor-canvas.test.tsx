// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CaptionLine, FramedPart, Rect } from "@/lib/api/types";
import type { SourceSize } from "@/lib/crop";

import { EditorCanvas } from "./editor-canvas";

const SOURCE: SourceSize = { width: 1920, height: 1080 };
const MAIN_CROP: Rect = { x: 0, y: 0, w: 0.5, h: 1 };
const FACECAM_CROP: Rect = { x: 0.05, y: 0.55, w: 0.25, h: 0.3 };

type CanvasProps = React.ComponentProps<typeof EditorCanvas>;

beforeEach(() => {
  // jsdom has no media playback; followers may try to play along with the lead.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
    Promise.resolve(),
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderCanvas(overrides: Partial<CanvasProps> = {}) {
  const onVideo = vi.fn();
  const onLoadedMetadata = vi.fn();
  const onTimeUpdate = vi.fn();
  const onPlayingChange = vi.fn();
  const onError = vi.fn();
  const view = render(
    <EditorCanvas
      src="/preview.mp4"
      label="Preview of clip 1"
      layout="center_crop"
      mainCrop={MAIN_CROP}
      facecamCrop={null}
      source={SOURCE}
      facecamFraction={0.35}
      captionStyle={null}
      onVideo={onVideo}
      onLoadedMetadata={onLoadedMetadata}
      onTimeUpdate={onTimeUpdate}
      onPlayingChange={onPlayingChange}
      onError={onError}
      {...overrides}
    />,
  );
  return {
    ...view,
    onVideo,
    onLoadedMetadata,
    onTimeUpdate,
    onPlayingChange,
    onError,
  };
}

const canvas = () => screen.getByTestId("editor-canvas");
const videos = () =>
  [...canvas().querySelectorAll("video")] as HTMLVideoElement[];
/** The lead video: the only one with an accessible name (followers are hidden). */
const lead = () => videos().find((video) => video.getAttribute("aria-label"))!;
/** The pane a video sits in (its wrapper), whose style places the pane. */
const paneOf = (video: HTMLVideoElement) => video.parentElement as HTMLElement;
const pct = (value: string) => Number.parseFloat(value);

describe("the lead video", () => {
  it("plays the preview under its label and hands the element to the parent", () => {
    const { onVideo } = renderCanvas();
    expect(canvas().getAttribute("data-layout")).toBe("center_crop");
    expect(canvas().className).toContain("aspect-[9/16]");
    const video = lead();
    expect(video.getAttribute("src")).toBe("/preview.mp4");
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.playsInline).toBe(true);
    expect(onVideo).toHaveBeenCalledWith(video);
    expect(onVideo).toHaveBeenCalledTimes(1);
  });

  it("reports loaded metadata, time, play, pause, end and errors upward", () => {
    const { onLoadedMetadata, onTimeUpdate, onPlayingChange, onError } =
      renderCanvas();
    const video = lead();
    fireEvent.loadedMetadata(video);
    expect(onLoadedMetadata).toHaveBeenCalledWith(video);
    fireEvent.timeUpdate(video);
    expect(onTimeUpdate).toHaveBeenCalledWith(video);
    fireEvent.play(video);
    expect(onPlayingChange).toHaveBeenLastCalledWith(true);
    fireEvent.pause(video);
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
    fireEvent.play(video);
    fireEvent.ended(video);
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
    fireEvent.error(video);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("tells the parent the video is gone when the preview goes away or unmounts", () => {
    const { onVideo, rerender } = renderCanvas();
    rerender(
      <EditorCanvas
        src={null}
        label="Preview of clip 1"
        layout="center_crop"
        mainCrop={MAIN_CROP}
        facecamCrop={null}
        source={SOURCE}
        facecamFraction={0.35}
        captionStyle={null}
        onVideo={onVideo}
      />,
    );
    expect(videos()).toHaveLength(0);
    expect(onVideo).toHaveBeenLastCalledWith(null);
  });

  it("unmounting releases the lead video", () => {
    const { onVideo, unmount } = renderCanvas();
    unmount();
    expect(onVideo).toHaveBeenLastCalledWith(null);
  });

  it("shows the overlay and no video while there is no preview to play", () => {
    const { onVideo } = renderCanvas({
      src: null,
      overlay: <p>Preparing the preview…</p>,
    });
    expect(videos()).toHaveLength(0);
    expect(screen.getByText("Preparing the preview…")).toBeTruthy();
    expect(onVideo).not.toHaveBeenCalled();
  });
});

describe("where the panes sit", () => {
  it("fills the frame from the main crop box in Fill", () => {
    renderCanvas({ layout: "center_crop", mainCrop: MAIN_CROP });
    const pane = paneOf(lead());
    expect(pct(pane.style.top)).toBeCloseTo(0, 3);
    expect(pct(pane.style.height)).toBeCloseTo(100, 3);
    // The 9:16 pane shows the crop's widest 9:16 band: 0.5 × 1 source, cropped
    // to x 0.0918…, w 81/256 of the width, so the video is scaled by 256/81.
    const style = lead().style;
    expect(pct(style.width)).toBeCloseTo(100 / (81 / 256), 2);
    expect(pct(style.height)).toBeCloseTo(100, 2);
    expect(pct(style.top)).toBeCloseTo(0, 2);
    expect(pct(style.left)).toBeCloseTo(-29.01, 1);
    // Fill has no facecam pane, even with a facecam box around.
    expect(screen.queryByTestId("facecam-pane")).toBeNull();
    expect(videos()).toHaveLength(1);
  });

  it("shows the main crop where its path is at the playhead", () => {
    const crop: Rect = { x: 0, y: 0, w: 81 / 256, h: 1 };
    const cropPath = [
      { at_s: 100, x: 0.3, ease_s: 0 },
      { at_s: 105, x: 0.7, ease_s: 0 },
    ];
    for (const [playheadS, middle] of [
      [102, 0.3],
      [105, 0.7],
    ]) {
      renderCanvas({ mainCrop: crop, cropPath, playheadS });
      expect(pct(lead().style.left)).toBeCloseTo(
        ((crop.w / 2 - middle) / crop.w) * 100,
        2,
      );
      cleanup();
    }
  });

  it("follows the path every frame while it plays", async () => {
    const crop: Rect = { x: 0, y: 0, w: 81 / 256, h: 1 };
    renderCanvas({
      layout: "center_crop",
      mainCrop: crop,
      cropPath: [
        { at_s: 100, x: 0.3, ease_s: 0 },
        { at_s: 105, x: 0.7, ease_s: 0 },
      ],
      mediaStartS: 90,
      playing: true,
      playheadS: 102, // the last `timeupdate`
    });
    const video = lead();
    video.currentTime = 15.2;
    await vi.waitFor(() =>
      expect(pct(video.style.left)).toBeCloseTo(
        ((crop.w / 2 - 0.7) / crop.w) * 100,
        2,
      ),
    );
    expect(lead()).toBe(video);
  });

  describe("a clip framed in parts", () => {
    const WIDE = 81 / 256; // a 9:16 crop of a 16:9 frame
    const PARTS: FramedPart[] = [
      {
        start_s: 100,
        end_s: 105,
        kind: "full_camera",
        crop: { x: 0.1, y: 0, w: WIDE, h: 1 },
      },
      {
        start_s: 105,
        end_s: 110,
        kind: "facecam",
        crop: { x: 0.3, y: 0, w: WIDE / 0.6, h: 1 },
        facecam_crop: { x: 0.7, y: 0, w: 0.25, h: 0.316 },
        facecam_fraction: 0.4,
      },
      {
        start_s: 110,
        end_s: 115,
        kind: "gameplay",
        crop: { x: 0.6, y: 0, w: WIDE, h: 1 },
      },
    ];
    const split: Partial<CanvasProps> = {
      layout: "stacked",
      facecamCrop: FACECAM_CROP,
      parts: PARTS,
      mediaStartS: 90,
    };
    /** The left edge of what the lead video shows, across the source frame. */
    const shownLeft = () => -pct(lead().style.left) / pct(lead().style.width);

    it("shows the part under the playhead, as the render does", () => {
      for (const [playheadS, layout, left] of [
        [98, "center_crop", 0.1], // before the clip
        [104.9, "center_crop", 0.1],
        [105, "stacked", 0.3], // right on the cut
        [109, "stacked", 0.3],
        [112, "center_crop", 0.6],
        [120, "center_crop", 0.6], // after it
      ] as const) {
        renderCanvas({ ...split, playheadS });
        expect(canvas().dataset.layout).toBe(layout);
        expect(shownLeft()).toBeCloseTo(left, 3);
        const facecamPane = screen.queryByTestId("facecam-pane");
        if (layout === "stacked") {
          expect(pct(facecamPane!.style.height)).toBeCloseTo(40, 3);
          expect(pct(paneOf(lead()).style.top)).toBeCloseTo(40, 3);
          const copy = facecamPane!.querySelector("video")!;
          expect(-pct(copy.style.left) / pct(copy.style.width)).toBeCloseTo(
            0.7,
            2,
          );
        } else {
          expect(facecamPane).toBeNull();
          expect(pct(paneOf(lead()).style.height)).toBeCloseTo(100, 3);
        }
        cleanup();
      }
    });

    it("changes with the parts while it plays, on the same videos", async () => {
      renderCanvas({ ...split, playing: true, playheadS: 101 });
      const video = lead();
      const copy = videos().find((each) => each !== video)!;
      expect(shownLeft()).toBeCloseTo(0.1, 3);

      video.currentTime = 16;
      await vi.waitFor(() => expect(canvas().dataset.part).toBe("facecam"));
      expect(canvas().dataset.layout).toBe("stacked");
      expect(screen.getByTestId("facecam-pane").contains(copy)).toBe(true);

      video.currentTime = 21;
      await vi.waitFor(() => expect(canvas().dataset.part).toBe("gameplay"));
      expect(shownLeft()).toBeCloseTo(0.6, 3);
      expect(lead()).toBe(video);
      expect(videos()).toContain(copy); // still loaded for the next facecam part
    });
  });

  it("shows the whole frame when Fill has no main crop", () => {
    renderCanvas({ layout: "center_crop", mainCrop: null });
    // The full 16:9 frame's centred 9:16 band starts at x = (1 − 81/256) / 2.
    expect(pct(lead().style.left)).toBeCloseTo(-108.02, 1);
    expect(pct(lead().style.width)).toBeCloseTo(100 / (81 / 256), 2);
  });

  it("puts the facecam on top for the facecam's share in Split facecam", () => {
    renderCanvas({
      layout: "stacked",
      mainCrop: FACECAM_CROP,
      facecamCrop: FACECAM_CROP,
      facecamFraction: 0.35,
    });
    const facecamPane = screen.getByTestId("facecam-pane");
    expect(pct(facecamPane.style.top)).toBeCloseTo(0, 3);
    expect(pct(facecamPane.style.height)).toBeCloseTo(35, 3);
    expect(facecamPane.className).toContain("border-b");
    const mainPane = paneOf(lead());
    expect(pct(mainPane.style.top)).toBeCloseTo(35, 3);
    expect(pct(mainPane.style.height)).toBeCloseTo(65, 3);
    // The facecam pane carries a muted, hidden follower copy of the preview.
    const follower = facecamPane.querySelector("video") as HTMLVideoElement;
    expect(follower.getAttribute("aria-hidden")).toBe("true");
    expect(follower.muted).toBe(true);
    expect(follower.getAttribute("src")).toBe("/preview.mp4");
  });

  it("shows no facecam pane in Split facecam without a facecam box", () => {
    renderCanvas({ layout: "stacked", facecamCrop: null });
    expect(screen.queryByTestId("facecam-pane")).toBeNull();
    expect(videos()).toHaveLength(1);
  });

  it("clamps an out-of-range facecam share to a usable split", () => {
    const { rerender } = renderCanvas({
      layout: "stacked",
      facecamCrop: FACECAM_CROP,
      facecamFraction: 0,
    });
    const height = () => pct(screen.getByTestId("facecam-pane").style.height);
    expect(height()).toBeCloseTo(5, 3);
    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="stacked"
        mainCrop={MAIN_CROP}
        facecamCrop={FACECAM_CROP}
        source={SOURCE}
        facecamFraction={1}
        captionStyle={null}
        onVideo={() => {}}
      />,
    );
    expect(height()).toBeCloseTo(95, 3);
  });

  it("falls back to the default split for a broken facecam share", () => {
    const { rerender } = renderCanvas({
      layout: "stacked",
      facecamCrop: FACECAM_CROP,
      facecamFraction: Number.NaN,
    });
    const height = () => pct(screen.getByTestId("facecam-pane").style.height);
    // NaN used to become a "NaN%" pane; the pane aspects already fall back to
    // the default share for a non-finite fraction, so the panes must agree.
    expect(height()).toBeCloseTo(35, 3);
    expect(pct(paneOf(lead()).style.top)).toBeCloseTo(35, 3);

    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="stacked"
        mainCrop={MAIN_CROP}
        facecamCrop={FACECAM_CROP}
        source={SOURCE}
        facecamFraction={Number.POSITIVE_INFINITY}
        captionStyle={null}
        onVideo={() => {}}
      />,
    );
    expect(height()).toBeCloseTo(35, 3);
  });

  it("trims the facecam pane around the face when the server found one", () => {
    const face = { x: 0.09, y: 0.56, w: 0.1, h: 0.12 };
    const { rerender } = renderCanvas({
      layout: "stacked",
      facecamCrop: FACECAM_CROP,
      facecamFocus: null,
    });
    const follower = () =>
      screen
        .getByTestId("facecam-pane")
        .querySelector("video") as HTMLVideoElement;
    const centredTop = pct(follower().style.top);

    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="stacked"
        mainCrop={MAIN_CROP}
        facecamCrop={FACECAM_CROP}
        facecamFocus={face}
        source={SOURCE}
        facecamFraction={0.35}
        captionStyle={null}
        onVideo={() => {}}
      />,
    );
    // A face near the box's top pulls the shown region up: the video moves down
    // on screen (a less negative offset) compared with the box's middle.
    expect(pct(follower().style.top)).toBeGreaterThan(centredTop);
  });

  it("puts the whole stream on top and the facecam below in Screen share", () => {
    renderCanvas({
      layout: "screenshare",
      mainCrop: { x: 0, y: 0, w: 1, h: 1 },
      facecamCrop: FACECAM_CROP,
    });
    const facecamPane = screen.getByTestId("facecam-pane");
    // 16:9 fit to width: 607.5 of 1920 high, so the seam sits at 31.64%.
    expect(pct(facecamPane.style.top)).toBeCloseTo(31.640625, 3);
    expect(pct(facecamPane.style.height)).toBeCloseTo(68.359375, 3);
    expect(facecamPane.className).toContain("border-t");
    expect(pct(paneOf(lead()).style.height)).toBeCloseTo(31.640625, 3);
  });

  it("centres the whole frame in a band over a blurred copy in Full frame", () => {
    renderCanvas({
      layout: "fit",
      mainCrop: MAIN_CROP,
      facecamCrop: FACECAM_CROP,
    });
    expect(screen.queryByTestId("facecam-pane")).toBeNull();
    expect(videos()).toHaveLength(2);
    const [backdrop] = videos();
    expect(backdrop.className).toContain("blur-xl");
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    // The band is centred: (1 − 0.31640625) / 2 from the top.
    const mainPane = paneOf(lead());
    expect(pct(mainPane.style.top)).toBeCloseTo(34.1796875, 3);
    expect(pct(mainPane.style.height)).toBeCloseTo(31.640625, 3);
    // Full frame ignores the main crop: the whole frame fills the band.
    expect(pct(lead().style.width)).toBeCloseTo(100, 3);
    expect(pct(lead().style.height)).toBeCloseTo(100, 3);
    expect(pct(lead().style.left)).toBeCloseTo(0, 3);
  });
});

describe("odd source shapes", () => {
  it("fills the frame from a portrait source, which is already 9:16-wide", () => {
    renderCanvas({
      layout: "center_crop",
      mainCrop: null,
      source: { width: 1080, height: 1920 },
    });
    const style = lead().style;
    expect(pct(style.width)).toBeCloseTo(100, 3);
    expect(pct(style.height)).toBeCloseTo(100, 3);
    expect(pct(style.left)).toBeCloseTo(0, 3);
  });

  it("treats a missing or zero source as 16:9 in Screen share", () => {
    const { rerender } = renderCanvas({
      layout: "screenshare",
      facecamCrop: FACECAM_CROP,
      source: null,
    });
    expect(pct(screen.getByTestId("facecam-pane").style.top)).toBeCloseTo(
      31.640625,
      3,
    );
    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="screenshare"
        mainCrop={MAIN_CROP}
        facecamCrop={FACECAM_CROP}
        source={{ width: 0, height: 0 }}
        facecamFraction={0.35}
        captionStyle={null}
        onVideo={() => {}}
      />,
    );
    expect(pct(screen.getByTestId("facecam-pane").style.top)).toBeCloseTo(
      31.640625,
      3,
    );
  });

  it("caps a very tall source's top pane in Screen share and Full frame", () => {
    const tall: SourceSize = { width: 1, height: 1000 };
    const { rerender } = renderCanvas({
      layout: "screenshare",
      facecamCrop: FACECAM_CROP,
      source: tall,
    });
    // The 1248 px cap: the facecam keeps 35%.
    expect(pct(screen.getByTestId("facecam-pane").style.top)).toBeCloseTo(
      65,
      3,
    );

    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="fit"
        mainCrop={MAIN_CROP}
        facecamCrop={null}
        source={tall}
        facecamFraction={0.35}
        captionStyle={null}
        onVideo={() => {}}
      />,
    );
    // Fit to width covers the whole height of a narrower-than-output source.
    expect(pct(paneOf(lead()).style.top)).toBeCloseTo(0, 3);
    expect(pct(paneOf(lead()).style.height)).toBeCloseTo(100, 3);
  });

  it("gives a square source most of the height in Screen share", () => {
    renderCanvas({
      layout: "screenshare",
      facecamCrop: FACECAM_CROP,
      source: { width: 1080, height: 1080 },
    });
    expect(pct(screen.getByTestId("facecam-pane").style.top)).toBeCloseTo(
      56.25,
      3,
    );
  });
});

describe("captions on the canvas", () => {
  it("shows no caption sample when no style is chosen", () => {
    renderCanvas({ captionStyle: null });
    expect(screen.queryByTestId("caption-sample")).toBeNull();
    expect(screen.queryByTestId("caption-sample-label")).toBeNull();
  });

  it("shows a labelled sample in the style, even without a playable preview", () => {
    renderCanvas({ captionStyle: "classic", src: null });
    const sample = screen.getByTestId("caption-sample");
    expect(sample.getAttribute("data-caption-source")).toBe("sample");
    expect(sample.textContent).toContain("Your words here");
    expect(screen.getByTestId("caption-sample-label").textContent).toBe(
      "Sample captions",
    );
  });

  it("says captions are loading, ahead of still-rendering", () => {
    const { rerender } = renderCanvas({
      captionStyle: "classic",
      captionsLoading: true,
      captionsPreparing: true,
    });
    expect(screen.getByTestId("caption-sample-label").textContent).toBe(
      "Loading captions…",
    );
    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="center_crop"
        mainCrop={MAIN_CROP}
        facecamCrop={null}
        source={SOURCE}
        facecamFraction={0.35}
        captionStyle="classic"
        captionsPreparing
        onVideo={() => {}}
      />,
    );
    expect(screen.getByTestId("caption-sample-label").textContent).toBe(
      "Sample captions · clip rendering…",
    );
  });

  const LINES: CaptionLine[] = [
    {
      text: "Hello brave world",
      start_s: 100,
      end_s: 110,
      words: [
        { text: "Hello", start_s: 100, end_s: 101 },
        { text: "brave", start_s: 101, end_s: 102 },
        { text: "world", start_s: 102, end_s: 103 },
      ],
    },
  ];

  it("shows the clip's own line at the playhead, with no sample label", () => {
    renderCanvas({
      captionStyle: "classic",
      captionLines: LINES,
      captionsPreparing: true,
      mediaStartS: 90,
      playheadS: 102.5,
    });
    const sample = screen.getByTestId("caption-sample");
    expect(sample.getAttribute("data-caption-source")).toBe("clip");
    expect(sample.textContent).toContain("Hello brave world");
    expect(screen.queryByTestId("caption-sample-label")).toBeNull();
  });

  it("shows nothing between the clip's lines, or for a line-less render", () => {
    const { rerender } = renderCanvas({
      captionStyle: "classic",
      captionLines: LINES,
      mediaStartS: 90,
      playheadS: 115,
    });
    expect(screen.getByTestId("caption-sample").textContent?.trim()).toBe("");
    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="center_crop"
        mainCrop={MAIN_CROP}
        facecamCrop={null}
        source={SOURCE}
        facecamFraction={0.35}
        captionStyle="classic"
        captionLines={[]}
        mediaStartS={90}
        playheadS={102.5}
        onVideo={() => {}}
      />,
    );
    const sample = screen.getByTestId("caption-sample");
    expect(sample.getAttribute("data-caption-source")).toBe("clip");
    expect(sample.textContent?.trim()).toBe("");
    expect(screen.queryByTestId("caption-sample-label")).toBeNull();
  });

  it("places each style where the renderer puts it", () => {
    const placed = () =>
      canvas().querySelector("[data-caption-edge]") as HTMLElement;
    const { rerender } = renderCanvas({ captionStyle: "classic" });
    // Classic sits centred 74% down.
    expect(placed().getAttribute("data-caption-edge")).toBe("center");
    expect(pct(placed().style.top)).toBeCloseTo(74, 3);

    rerender(
      <EditorCanvas
        src="/preview.mp4"
        label="Preview of clip 1"
        layout="center_crop"
        mainCrop={MAIN_CROP}
        facecamCrop={null}
        source={SOURCE}
        facecamFraction={0.35}
        captionStyle="minimal"
        onVideo={() => {}}
      />,
    );
    // Minimal sits 19.3% up from the bottom instead.
    expect(placed().getAttribute("data-caption-edge")).toBe("bottom");
    expect(pct(placed().style.bottom)).toBeCloseTo(19.3, 3);
  });

  it("centres every style on the seam in Screen share", () => {
    renderCanvas({
      layout: "screenshare",
      captionStyle: "minimal",
      facecamCrop: FACECAM_CROP,
    });
    const placed = canvas().querySelector("[data-caption-edge]") as HTMLElement;
    // Even Minimal centres on the seam (31.64% down) rather than sitting low.
    expect(placed.getAttribute("data-caption-edge")).toBe("center");
    expect(pct(placed.style.top)).toBeCloseTo(31.640625, 3);
    expect(within(canvas()).getByTestId("caption-sample")).toBeTruthy();
  });
});
