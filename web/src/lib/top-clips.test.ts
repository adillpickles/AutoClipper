import { describe, expect, it } from "vitest";

import { TOP_CLIPS } from "@/lib/top-clips";

describe("TOP_CLIPS", () => {
  it("is the top 10 the results screen renders (PRD § 4)", () => {
    expect(TOP_CLIPS).toBe(10);
  });
});
