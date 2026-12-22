import { describe, expect, it } from "vitest";

import type { Export, Progress } from "@/lib/api/types";
import {
  clipFailure,
  clipLayoutNote,
  isClipReady,
  isClipWorking,
  PENDING_CLIP,
  renderPercent,
  sameClipExport,
  type ClipExport,
} from "./clip-export";

function exportState(overrides: Partial<Export> = {}): Export {
  return {
    export_id: "exp_1",
    job_id: "job_1",
    candidate_id: "c001",
    video_id: "9000000001",
    start_s: 10,
    end_s: 40,
    layout: "center_crop",
    captions: false,
    state: "queued",
    progress: null,
    error: null,
    download_url: null,
    created_at: "2026-11-20T12:00:00Z",
    started_at: null,
    updated_at: "2026-11-20T12:00:00Z",
    finished_at: null,
    ...overrides,
  };
}

function progress(overrides: Partial<Progress> = {}): Progress {
  return {
    stage: "rendering",
    stage_index: 2,
    stage_count: 3,
    stage_fraction: null,
    message: "Rendering the clip",
    ...overrides,
  };
}

describe("clip state helpers", () => {
  it("classifies ready and working clips", () => {
    const ready: ClipExport = {
      kind: "export",
      export: exportState({ state: "done", download_url: "/f.mp4" }),
      url: "/f.mp4",
    };
    expect(isClipReady(ready)).toBe(true);
    expect(isClipReady(undefined)).toBe(false);
    expect(
      isClipReady({
        kind: "export",
        export: exportState({ state: "done" }),
        url: null,
      }),
    ).toBe(false);
    expect(
      isClipReady({
        kind: "export",
        export: exportState({ state: "running" }),
        url: "/f.mp4",
      }),
    ).toBe(false);
    expect(isClipReady({ kind: "idle", preview: null })).toBe(false);

    expect(isClipWorking(undefined)).toBe(true);
    expect(isClipWorking(PENDING_CLIP)).toBe(true);
    expect(isClipWorking({ kind: "idle", preview: null })).toBe(false);
    expect(isClipWorking({ kind: "unavailable", message: "x" })).toBe(false);
    expect(isClipWorking({ kind: "error", message: "x" })).toBe(false);
    expect(
      isClipWorking({
        kind: "export",
        export: exportState({ state: "queued" }),
        url: null,
      }),
    ).toBe(true);
    expect(
      isClipWorking({
        kind: "export",
        export: exportState({ state: "running" }),
        url: null,
      }),
    ).toBe(true);
    expect(
      isClipWorking({
        kind: "export",
        export: exportState({ state: "done" }),
        url: "/f",
      }),
    ).toBe(false);
    expect(
      isClipWorking({
        kind: "export",
        export: exportState({ state: "failed" }),
        url: null,
      }),
    ).toBe(false);
  });

  it("reads layout notes and failures only from finished or failed exports", () => {
    expect(
      clipLayoutNote({
        kind: "export",
        export: exportState({ state: "done", layout_note: "Fell back." }),
        url: "/f",
      }),
    ).toBe("Fell back.");
    expect(
      clipLayoutNote({
        kind: "export",
        export: exportState({ state: "running", layout_note: "Fell back." }),
        url: null,
      }),
    ).toBeNull();
    expect(clipLayoutNote({ kind: "error", message: "x" })).toBeNull();

    expect(clipFailure({ kind: "error", message: "Couldn't render." })).toBe(
      "Couldn't render.",
    );
    expect(
      clipFailure({
        kind: "export",
        export: exportState({
          state: "failed",
          error: { code: "internal_error", message: "Broken.", details: null },
        }),
        url: null,
      }),
    ).toBe("Broken.");
    expect(
      clipFailure({
        kind: "export",
        export: exportState({ state: "failed", error: null }),
        url: null,
      }),
    ).toBe("Rendering failed.");
    expect(
      clipFailure({
        kind: "export",
        export: exportState({ state: "done" }),
        url: "/f",
      }),
    ).toBeNull();
  });
});

describe("renderPercent under hostile progress", () => {
  it("clamps estimates and falls back when they aren't finite numbers", () => {
    expect(renderPercent(null)).toBeNull();
    expect(renderPercent(progress({ overall_fraction: 0 }))).toBe(0);
    expect(renderPercent(progress({ overall_fraction: 0.564 }))).toBe(56);
    expect(renderPercent(progress({ overall_fraction: 1 }))).toBe(100);
    expect(renderPercent(progress({ overall_fraction: 1.4 }))).toBe(100);
    expect(renderPercent(progress({ overall_fraction: -0.2 }))).toBe(0);
    // NaN must fall back to the stage estimate, not render "NaN%".
    expect(
      renderPercent(progress({ overall_fraction: Number.NaN, stage_index: 2 })),
    ).toBe(33);
    expect(
      renderPercent(progress({ overall_fraction: Infinity, stage_index: 2 })),
    ).toBe(33);
    expect(
      renderPercent(progress({ overall_fraction: -Infinity, stage_index: 2 })),
    ).toBe(33);
  });

  it("uses stage counts only when they are positive and handles bad stage fractions", () => {
    expect(renderPercent(progress({ stage_count: 0 }))).toBeNull();
    expect(renderPercent(progress({ stage_count: -3 }))).toBeNull();
    expect(renderPercent(progress({ stage_index: 0 }))).toBeNull();
    expect(renderPercent(progress({ stage_index: -1 }))).toBeNull();
    expect(
      renderPercent(
        progress({
          overall_fraction: null,
          stage_count: Number.NaN,
          stage_index: 1,
          stage_fraction: 0.5,
        }),
      ),
    ).toBeNull();
    expect(
      renderPercent(
        progress({
          overall_fraction: null,
          stage_count: 3,
          stage_index: Number.NaN,
          stage_fraction: 0.5,
        }),
      ),
    ).toBeNull();
    expect(renderPercent(progress({ stage_index: 1, stage_fraction: 0 }))).toBe(
      0,
    );
    expect(
      renderPercent(progress({ stage_index: 1, stage_fraction: 0.5 })),
    ).toBe(17);
    expect(
      renderPercent(progress({ stage_index: 1, stage_fraction: Number.NaN })),
    ).toBe(0);
    expect(
      renderPercent(
        progress({ stage_index: 1, stage_fraction: Number.POSITIVE_INFINITY }),
      ),
    ).toBe(0);
    expect(renderPercent(progress({ stage_index: 9, stage_fraction: 1 }))).toBe(
      100,
    );
  });
});

describe("sameClipExport", () => {
  it("compares each state shape and treats equivalent empty previews as equal", () => {
    expect(sameClipExport(undefined, PENDING_CLIP)).toBe(false);
    expect(sameClipExport(PENDING_CLIP, PENDING_CLIP)).toBe(true);
    expect(
      sameClipExport(
        { kind: "idle", preview: null },
        { kind: "idle", preview: null },
      ),
    ).toBe(true);
    expect(
      sameClipExport(
        { kind: "idle", preview: null },
        { kind: "idle", preview: { url: "/p", atS: 1 } },
      ),
    ).toBe(false);
    expect(
      sameClipExport(
        { kind: "unavailable", message: "a" },
        { kind: "unavailable", message: "a" },
      ),
    ).toBe(true);
    expect(
      sameClipExport(
        { kind: "unavailable", message: "a" },
        { kind: "error", message: "a" },
      ),
    ).toBe(false);
    const current: ClipExport = {
      kind: "export",
      export: exportState(),
      url: null,
    };
    expect(
      sameClipExport(current, {
        kind: "export",
        export: exportState(),
        url: null,
      }),
    ).toBe(true);
    expect(
      sameClipExport(current, {
        kind: "export",
        export: exportState({ state: "done" }),
        url: "/f",
      }),
    ).toBe(false);
  });
});
