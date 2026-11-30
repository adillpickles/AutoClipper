// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { CaptionStyleThumb, LayoutThumb } from "./style-thumbs";

afterEach(cleanup);

describe("LayoutThumb", () => {
  it("draws ScreenShare as a 16:9 screen on top and the facecam filling the rest", () => {
    const { container } = render(<LayoutThumb layout="screenshare" />);
    const column = container.querySelector(".flex-col") as HTMLElement;
    expect(column).toBeTruthy();
    const [screen, facecam] = Array.from(column.children) as HTMLElement[];
    expect(screen.className).toContain("aspect-video");
    // It fills whatever is left, at any frame shape: no fixed offset.
    expect(facecam.className).toContain("flex-1");
    expect(container.innerHTML).not.toContain("31.6%");
  });
});

describe("CaptionStyleThumb", () => {
  it("keeps the compact Bold sample clear of the check mark", () => {
    const { container: full } = render(<CaptionStyleThumb style="bold" />);
    expect(full.innerHTML).toContain("text-[15px]");
    cleanup();
    const { container } = render(<CaptionStyleThumb style="bold" compact />);
    expect(container.innerHTML).toContain("text-[13px]");
    expect(container.innerHTML).toContain("top-[62%]");
  });
});
