import { describe, expect, it } from "vitest";

import { PLACEMENT_MARGIN_PX, placementScroll, TOP_BAR_PX } from "./placement";

describe("placementScroll", () => {
  it("doesn't scroll when the player and the track are already on screen", () => {
    expect(
      placementScroll({ viewTop: 300, trackBottom: 860, viewportHeight: 900 }),
    ).toBeNull();
  });

  it("scrolls only as far as the track's bottom needs, keeping what's above in sight", () => {
    // The track ends 300 px below the screen: 300 px plus the margin brings it in.
    expect(
      placementScroll({ viewTop: 600, trackBottom: 1200, viewportHeight: 900 }),
    ).toBe(300 + PLACEMENT_MARGIN_PX);
  });

  it("never scrolls the view's top under the top bar", () => {
    // A view taller than the screen: its top stops just under the top bar.
    expect(
      placementScroll({ viewTop: 400, trackBottom: 1500, viewportHeight: 900 }),
    ).toBe(400 - TOP_BAR_PX - PLACEMENT_MARGIN_PX);
  });

  it("scrolls back up when the view's top is under the top bar", () => {
    expect(
      placementScroll({ viewTop: -100, trackBottom: 600, viewportHeight: 900 }),
    ).toBe(-100 - TOP_BAR_PX - PLACEMENT_MARGIN_PX);
  });
});
