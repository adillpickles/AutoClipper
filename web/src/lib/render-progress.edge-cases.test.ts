import { describe, expect, it } from "vitest";

import type { Progress } from "@/lib/api/types";
import { renderPercent, renderProgressText } from "./render-progress";

function progress(overrides: Partial<Progress> = {}): Progress {
  return {
    stage: "rendering",
    stage_index: 3,
    stage_count: 3,
    stage_fraction: 0.5,
    message: "Rendering the clip",
    ...overrides,
  };
}

describe("renderPercent with hostile progress", () => {
  it("clamps overall fractions and ignores non-finite ones", () => {
    expect(renderPercent(null)).toBeNull();
    expect(renderPercent(undefined)).toBeNull();
    expect(renderPercent(progress({ overall_fraction: 0 }))).toBe(0);
    expect(renderPercent(progress({ overall_fraction: 0.423 }))).toBe(42);
    expect(renderPercent(progress({ overall_fraction: 1.4 }))).toBe(100);
    expect(renderPercent(progress({ overall_fraction: -0.2 }))).toBe(0);
    expect(
      renderPercent(
        progress({
          overall_fraction: Number.NaN,
          stage_index: 2,
          stage_fraction: null,
        }),
      ),
    ).toBe(33);
    expect(
      renderPercent(
        progress({
          overall_fraction: Infinity,
          stage_index: 2,
          stage_fraction: null,
        }),
      ),
    ).toBe(33);
  });

  it("clamps bad stage fractions and returns null without positive counts", () => {
    expect(renderPercent(progress({ stage_count: 0 }))).toBeNull();
    expect(renderPercent(progress({ stage_count: -1 }))).toBeNull();
    expect(renderPercent(progress({ stage_index: 0 }))).toBeNull();
    expect(renderPercent(progress({ stage_index: -2 }))).toBeNull();
    expect(renderPercent(progress({ stage_count: Number.NaN }))).toBeNull();
    expect(renderPercent(progress({ stage_index: Number.NaN }))).toBeNull();
    expect(
      renderPercent(progress({ stage_index: 1, stage_fraction: -0.5 })),
    ).toBe(0);
    expect(
      renderPercent(progress({ stage_index: 1, stage_fraction: Number.NaN })),
    ).toBe(0);
    expect(renderPercent(progress({ stage_index: 1, stage_fraction: 2 }))).toBe(
      33,
    );
    expect(
      renderPercent(progress({ stage_index: 1, stage_fraction: null })),
    ).toBe(0);
    expect(
      renderPercent(progress({ stage_index: 2, stage_fraction: null })),
    ).toBe(33);
    expect(
      renderPercent(progress({ stage_index: 3, stage_fraction: 0.5 })),
    ).toBe(83);
    expect(renderPercent(progress({ stage_index: 9, stage_fraction: 1 }))).toBe(
      100,
    );
  });
});

describe("renderProgressText edge cases", () => {
  it("falls back for missing, empty and whitespace messages", () => {
    expect(renderProgressText(null, "Rendering")).toEqual({
      label: "Rendering",
      step: null,
    });
    expect(renderProgressText(progress({ message: "" }), "Rendering")).toEqual({
      label: "Rendering",
      step: "Step 3 of 3",
    });
    expect(
      renderProgressText(progress({ message: "   " }), "Rendering"),
    ).toEqual({ label: "Rendering", step: "Step 3 of 3" });
  });

  it("shows a step only when both stage numbers are positive", () => {
    expect(
      renderProgressText(progress({ stage_index: 0 }), "Rendering").step,
    ).toBeNull();
    expect(
      renderProgressText(progress({ stage_count: 0 }), "Rendering").step,
    ).toBeNull();
    expect(
      renderProgressText(progress({ stage_index: -1 }), "Rendering").step,
    ).toBeNull();
    expect(
      renderProgressText(
        progress({ stage: "new_stage", message: "Doing something new" }),
        "Rendering",
      ),
    ).toEqual({ label: "Doing something new", step: "Step 3 of 3" });
  });
});
