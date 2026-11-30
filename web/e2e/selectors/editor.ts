import type { Page } from "@playwright/test";

export function editorPage(page: Page) {
  return {
    /** The clip's rank and title, in the focus page's top bar. */
    title: page.getByRole("banner").getByRole("heading", { level: 1 }),
    /** The 9:16 preview; `data-layout` names the layout it shows. */
    canvas: page.getByTestId("editor-canvas"),
    /** "Layout: Split facecam ▾" above the canvas, and the menu it opens. */
    layout: page.getByRole("button", { name: /^layout:/i }),
    layoutOption: (name: RegExp) =>
      page.getByRole("menu", { name: /^layout$/i }).getByRole("menuitemradio", {
        name,
      }),
    crop: page.getByRole("button", { name: /^crop$/i }),
    /** Crop mode's source frame and its boxes. */
    cropFrame: page.getByTestId("crop-frame"),
    cropBoxes: page.getByTestId("crop-frame").getByRole("group"),
    cropBox: (name: RegExp) =>
      page.getByTestId("crop-frame").getByRole("group", { name }),
    /** A box's corner handle ("main" or "facecam"; "nw", "ne", "sw" or "se"). */
    cropHandle: (box: "main" | "facecam", corner: "nw" | "ne" | "sw" | "se") =>
      page
        .getByTestId("crop-frame")
        .locator(`[data-crop-handles="${box}"] [data-corner="${corner}"]`),
    exportButton: page.getByRole("button", { name: /^export$/i }),
    /** The finished export's download, in the top bar. */
    download: page.getByRole("link", { name: /^download clip$/i }),
    reset: page.getByRole("button", { name: /^reset$/i }),
    /** The timeline under the canvas, its filmstrip (`data-status`) and the trim handles. */
    timeline: page.getByTestId("editor-timeline"),
    filmstrip: page.getByTestId("timeline-filmstrip"),
    /** The timeline's sideways-scrolling lanes. */
    timelineScroller: page.getByTestId("timeline-scroller"),
    trimStart: page.getByRole("slider", { name: /^clip start$/i }),
    trimEnd: page.getByRole("slider", { name: /^clip end$/i }),
    /** In the timeline's toolbar, beside "Set end to playhead". */
    setStartToPlayhead: page.getByRole("button", {
      name: /set start to playhead/i,
    }),
    /** The right tool strip (a bar along the bottom on a phone), its tools and their panels. */
    toolStrip: page.getByRole("group", { name: /editor tools/i }),
    tool: (name: RegExp) =>
      page
        .getByRole("group", { name: /editor tools/i })
        .getByRole("button", { name }),
    toolPanel: (name: RegExp) => page.getByRole("region", { name }),
    backToClips: page.getByRole("link", {
      name: /back to (the )?(clips|results)/i,
    }),
  };
}
