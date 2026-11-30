import { describe, expect, it } from "vitest";

import { renderPercent, renderProgressText } from "@/lib/render-progress";

describe("renderProgressText", () => {
  it("says the stage message once, with the step on its own line", () => {
    const text = renderProgressText(
      {
        stage: "rendering",
        stage_index: 3,
        stage_count: 3,
        stage_fraction: null,
        message: "Rendering the clip",
      },
      "Rendering…",
    );
    expect(text).toEqual({ label: "Rendering the clip", step: "Step 3 of 3" });
    // The QA bug: "Rendering… Rendering the clip".
    expect(`${text.label} ${text.step}`).not.toMatch(/Rendering.*Rendering/);
  });

  it("falls back before the first progress update or on an empty message", () => {
    expect(renderProgressText(null, "Rendering…")).toEqual({
      label: "Rendering…",
      step: null,
    });
    expect(
      renderProgressText(
        {
          stage: "mystery",
          stage_index: 0,
          stage_count: 0,
          stage_fraction: null,
          message: "  ",
        },
        "Starting the render…",
      ),
    ).toEqual({ label: "Starting the render…", step: null });
  });
});

describe("renderPercent", () => {
  const base = {
    stage: "rendering",
    stage_index: 3,
    stage_count: 3,
    stage_fraction: 0.5,
    message: "Rendering the clip",
  };

  it("uses the server's overall estimate when there is one", () => {
    expect(renderPercent({ ...base, overall_fraction: 0.423 })).toBe(42);
    expect(renderPercent({ ...base, overall_fraction: 1.4 })).toBe(100);
  });

  it("otherwise counts finished stages plus the current one's share", () => {
    expect(renderPercent(base)).toBe(83);
    expect(
      renderPercent({ ...base, stage_index: 1, stage_fraction: null }),
    ).toBe(0);
    expect(
      renderPercent({ ...base, stage_index: 2, stage_fraction: null }),
    ).toBe(33);
  });

  it("is null before the first update or without stage counts", () => {
    expect(renderPercent(null)).toBeNull();
    expect(renderPercent(undefined)).toBeNull();
    expect(renderPercent({ ...base, stage_count: 0 })).toBeNull();
    expect(renderPercent({ ...base, stage_index: 0 })).toBeNull();
  });
});
