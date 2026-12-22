import { describe, expect, it } from "vitest";

import { markerTone } from "@/components/how-it-works/marker-tone";

describe("markerTone", () => {
  it("fills a score peak as a solid accent marker", () => {
    expect(markerTone({ fromViewers: false }, false)).toBe(
      "bg-accent text-accent-ink",
    );
  });

  it("draws a moment viewers clipped as an accent ring", () => {
    expect(markerTone({ fromViewers: true }, false)).toBe(
      "border-2 border-accent bg-surface-canvas text-accent",
    );
  });

  it("gives the active marker the primary colours, whichever kind it is", () => {
    expect(markerTone({ fromViewers: false }, true)).toBe(
      "bg-primary text-primary-ink",
    );
    expect(markerTone({ fromViewers: true }, true)).toBe(
      "bg-primary text-primary-ink",
    );
  });

  it("ignores any other fields on the pick", () => {
    const pick = { fromViewers: true, rank: 3, label: "Clip 3" };
    expect(markerTone(pick, false)).toBe(
      "border-2 border-accent bg-surface-canvas text-accent",
    );
  });
});
