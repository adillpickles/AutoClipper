import { describe, expect, it } from "vitest";

import { edgeFadeStyle } from "@/components/ui/edge-fade";

// How far the fade reaches into each end of the row.
const FADE = "1.5rem";

describe("edgeFadeStyle", () => {
  it("adds no mask when everything fits", () => {
    expect(edgeFadeStyle(false, false)).toBeUndefined();
  });

  it("fades only the start when there is more content before it", () => {
    const mask = `linear-gradient(to right, transparent, black ${FADE}, black calc(100% - ${FADE}), black)`;
    expect(edgeFadeStyle(true, false)).toEqual({
      maskImage: mask,
      WebkitMaskImage: mask,
    });
  });

  it("fades only the end when there is more content after it", () => {
    const mask = `linear-gradient(to right, black, black ${FADE}, black calc(100% - ${FADE}), transparent)`;
    expect(edgeFadeStyle(false, true)).toEqual({
      maskImage: mask,
      WebkitMaskImage: mask,
    });
  });

  it("fades both ends when content is hidden on both sides", () => {
    const mask = `linear-gradient(to right, transparent, black ${FADE}, black calc(100% - ${FADE}), transparent)`;
    expect(edgeFadeStyle(true, true)).toEqual({
      maskImage: mask,
      WebkitMaskImage: mask,
    });
  });
});
