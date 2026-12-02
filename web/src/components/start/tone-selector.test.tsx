// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ToneSelector } from "./tone-selector";

afterEach(cleanup);

const OPTIONS = ["Clips", "Clips + highlights", "Highlights", "Shorts"].map(
  (label, index) => ({
    value: `p${index}`,
    label,
    icon: null,
    tone: "clips" as const,
  }),
);

describe("ToneSelector", () => {
  it("fades the edge that has more when its options don't fit", () => {
    render(
      <ToneSelector
        label="Preset"
        options={OPTIONS}
        value="p0"
        onChange={() => {}}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Preset" });
    expect(group.style.maskImage).toBe("");
    // A phone: 300px of options in a 200px row, scrolled to the start.
    Object.defineProperty(group, "scrollWidth", { value: 300 });
    Object.defineProperty(group, "clientWidth", { value: 200 });
    fireEvent.scroll(group);
    expect(group.style.maskImage).toMatch(/^linear-gradient\(to right, black/);
    expect(group.style.maskImage).toMatch(/transparent\)$/);
  });
});
