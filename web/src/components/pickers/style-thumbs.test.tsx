// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { CaptionStyle } from "@/lib/api/types";
import { SETUP_LAYOUTS } from "@/lib/profiles";

import {
  CaptionStyleThumb,
  LAYOUT_EXAMPLE_FRAME_SRC,
  LayoutThumb,
  layoutPreviewSrc,
} from "./style-thumbs";

afterEach(cleanup);

/** Where a `/…` URL's file lives: `web/public`. */
function publicFile(src: string): string {
  return join(process.cwd(), "public", ...src.split("/").filter(Boolean));
}

describe("LayoutThumb", () => {
  it("shows each layout's example picture, whole, as decoration", () => {
    for (const layout of SETUP_LAYOUTS) {
      const { container } = render(<LayoutThumb layout={layout} />);
      const image = container.querySelector("img") as HTMLImageElement;
      expect(image.getAttribute("src")).toBe(`/layouts/${layout}.svg`);
      // The picker names the option; the picture adds nothing for a screen reader.
      expect(image.getAttribute("alt")).toBe("");
      expect(image.className).toContain("object-contain");
      cleanup();
    }
  });

  it("draws the 16:9 source and each 9:16 layout in its own small SVG, from the same artwork", () => {
    function read(src: string) {
      const svg = readFileSync(publicFile(src), "utf8");
      expect(Buffer.byteLength(svg)).toBeLessThan(10 * 1024);
      return new DOMParser().parseFromString(svg, "image/svg+xml");
    }
    const source = read(LAYOUT_EXAMPLE_FRAME_SRC);
    expect(source.documentElement.getAttribute("viewBox")).toBe("0 0 320 180");

    for (const layout of SETUP_LAYOUTS) {
      const picture = read(layoutPreviewSrc(layout));
      // The size of the file itself, not of a view in it, which WebKit ignores.
      expect(picture.documentElement.getAttribute("viewBox")).toBe(
        "0 0 180 320",
      );
      for (const id of ["sky", "studio", "facecam", "source"]) {
        const art = source.getElementById(id)?.outerHTML;
        expect(art).toBeTruthy();
        expect(picture.getElementById(id)?.outerHTML).toBe(art);
      }
    }
  });
});

describe("CaptionStyleThumb", () => {
  const STYLES: CaptionStyle[] = [
    "classic",
    "bold",
    "karaoke",
    "boxed",
    "minimal",
  ];

  it("centres every style's sample, Minimal too", () => {
    const placements = STYLES.map((style) => {
      const { container } = render(<CaptionStyleThumb style={style} />);
      const sample = container.querySelector(
        `[data-caption-sample="${style}"]`,
      ) as HTMLElement;
      const classes = sample.className;
      cleanup();
      return classes;
    });
    for (const classes of placements) {
      expect(classes).toContain("top-1/2");
      expect(classes).toContain("-translate-y-1/2");
      expect(classes).toContain("text-center");
    }
    // The same placement for every style: none sits lower than the rest.
    expect(new Set(placements).size).toBe(1);
  });

  it("sizes the sample to its card, but never below a readable size, wrapping on a narrow card", () => {
    const { container } = render(<CaptionStyleThumb style="bold" compact />);
    const card = container.firstElementChild as HTMLElement;
    expect(card.className).toContain("[container-type:size]");
    const sample = container.querySelector(
      "[data-caption-sample]",
    ) as HTMLElement;
    expect(sample.className).toContain("text-[max(12px,11cqw)]");
    expect(sample.className).not.toContain("whitespace-nowrap");
  });
});
