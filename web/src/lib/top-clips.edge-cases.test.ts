import { describe, expect, it } from "vitest";

import { TOP_CLIPS } from "./top-clips";

describe("top clips constant", () => {
  it("is the ten automatic clips the product promises", () => {
    expect(TOP_CLIPS).toBe(10);
    expect(Number.isInteger(TOP_CLIPS)).toBe(true);
    expect(TOP_CLIPS).toBeGreaterThan(0);
  });
});
