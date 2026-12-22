// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";

import {
  clearHighlightsDraft,
  clearRememberedTrim,
  endHighlightsTrips,
  highlightsDraft,
  highlightsEditingLeft,
  isTrimReset,
  rememberExport,
  rememberHighlightsDraft,
  markHighlightsEditing,
  rememberTrim,
  rememberedExport,
  rememberedTrim,
  rememberedTrims,
} from "@/lib/job-state";
import {
  highlightsEditHref,
  highlightsReturnHref,
  pickedClipsFromParam,
} from "@/lib/highlights-edit";

describe("shared job state helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("persists and reads export IDs per job and candidate", () => {
    expect(rememberedExport("job_1", "c001")).toBeNull();
    rememberExport("job_1", "c001", "exp_a");
    rememberExport("job_1", "c002", "exp_b");
    rememberExport("job_2", "c001", "exp_other");

    expect(rememberedExport("job_1", "c001")).toBe("exp_a");
    expect(rememberedExport("job_1", "c002")).toBe("exp_b");
    expect(rememberedExport("job_2", "c001")).toBe("exp_other");
  });

  it("persists, reads, and clears per-candidate trims independently per job", () => {
    expect(rememberedTrims("job_1")).toEqual({});
    expect(rememberedTrim("job_1", "c001")).toBeNull();

    rememberTrim("job_1", "c001", { start_s: 113, end_s: 149 });
    rememberTrim("job_1", "c002", { start_s: 250.5, end_s: 275.25 });
    rememberTrim("job_2", "c001", { start_s: 10, end_s: 20 });

    expect(rememberedTrim("job_1", "c001")).toEqual({
      start_s: 113,
      end_s: 149,
    });
    expect(rememberedTrims("job_1")).toEqual({
      c001: { start_s: 113, end_s: 149 },
      c002: { start_s: 250.5, end_s: 275.25 },
    });

    clearRememberedTrim("job_1", "c001");
    expect(rememberedTrim("job_1", "c001")).toBeNull();
    expect(rememberedTrims("job_1")).toEqual({
      c002: { start_s: 250.5, end_s: 275.25 },
    });

    clearRememberedTrim("job_1", "c002");
    expect(rememberedTrims("job_1")).toEqual({});
    expect(window.localStorage.getItem("autoclipper.trims.job_1")).toBeNull();
  });

  it("ignores invalid trims and malformed localStorage payloads safely", () => {
    rememberTrim("job_1", "c001", { start_s: 50, end_s: 40 });
    rememberTrim("job_1", "c002", { start_s: -1, end_s: 10 });
    rememberTrim("job_1", "c003", { start_s: Number.NaN, end_s: 20 });
    expect(rememberedTrims("job_1")).toEqual({});

    window.localStorage.setItem(
      "autoclipper.trims.job_1",
      JSON.stringify({
        good: { start_s: 12, end_s: 34 },
        reversed: { start_s: 34, end_s: 12 },
        badType: "oops",
      }),
    );
    expect(rememberedTrims("job_1")).toEqual({
      good: { start_s: 12, end_s: 34 },
    });

    window.localStorage.setItem("autoclipper.trims.job_1", "{not-json");
    expect(rememberedTrims("job_1")).toEqual({});
  });

  it("records explicit reset markers without exposing them as saved trims", () => {
    rememberTrim("job_1", "c001", { start_s: 113, end_s: 148 });
    expect(isTrimReset("job_1", "c001")).toBe(false);

    clearRememberedTrim("job_1", "c001", { recordReset: true });
    expect(rememberedTrim("job_1", "c001")).toBeNull();
    expect(isTrimReset("job_1", "c001")).toBe(true);

    // Re-trimming clears the reset marker.
    rememberTrim("job_1", "c001", { start_s: 115, end_s: 148 });
    expect(isTrimReset("job_1", "c001")).toBe(false);
    expect(rememberedTrim("job_1", "c001")).toEqual({
      start_s: 115,
      end_s: 148,
    });
  });

  it("keeps highlights draft lists in order, including duplicate entries and their positions", () => {
    expect(highlightsDraft("job_1")).toBeNull();
    const options = {
      text_color: "#4ADE80",
      stroke_color: null,
      highlight_color: null,
      placement: "top" as const,
    };
    rememberHighlightsDraft("job_1", {
      picked: ["c002", "c001", "c002"],
      order: "custom",
      customOrder: ["c002", "c001", "c002", "c003"],
      captionsChoice: true,
      optionsSet: true,
      optionsChoice: options,
    });
    expect(highlightsDraft("job_1")).toEqual({
      picked: ["c002", "c001", "c002"],
      order: "custom",
      customOrder: ["c002", "c001", "c002", "c003"],
      captionsChoice: true,
      optionsSet: true,
      optionsChoice: options,
    });
    expect(highlightsDraft("job_2")).toBeNull();

    clearHighlightsDraft("job_1");
    expect(highlightsDraft("job_1")).toBeNull();
  });

  it("ends a highlights trip once another page shows, and keeps the trims", () => {
    const draft = {
      picked: ["c001"],
      order: "chronological" as const,
      customOrder: [],
      captionsChoice: null,
      optionsSet: false,
      optionsChoice: null,
    };
    const start = () => {
      for (const job of ["job 1", "job_2"]) {
        rememberHighlightsDraft(job, draft);
        markHighlightsEditing(job);
      }
    };
    start();
    rememberTrim("job 1", "c001", { start_s: 1, end_s: 9 });

    // The editor and the results are part of the trip, for their own job only.
    endHighlightsTrips("/jobs/job%201/results/c001");
    expect(highlightsDraft("job 1")).toEqual(draft);
    expect(highlightsEditingLeft("job 1")).toBe(true);
    expect(highlightsDraft("job_2")).toBeNull();
    endHighlightsTrips("/jobs/job%201/results");
    expect(highlightsDraft("job 1")).toEqual(draft);

    start();
    endHighlightsTrips("/library");
    expect(highlightsDraft("job 1")).toBeNull();
    expect(highlightsEditingLeft("job 1")).toBe(false);
    expect(highlightsDraft("job_2")).toBeNull();
    expect(rememberedTrim("job 1", "c001")).toEqual({ start_s: 1, end_s: 9 });
  });

  it("ignores malformed highlights drafts safely", () => {
    window.sessionStorage.setItem(
      "autoclipper.highlights-draft.job_1",
      JSON.stringify({
        picked: "c001",
        order: "custom",
        customOrder: [],
        captionsChoice: null,
        optionsSet: false,
        optionsChoice: null,
      }),
    );
    expect(highlightsDraft("job_1")).toBeNull();
    window.sessionStorage.setItem(
      "autoclipper.highlights-draft.job_1",
      "{not-json",
    );
    expect(highlightsDraft("job_1")).toBeNull();
  });

  it("builds editor links that keep the picked list in order", () => {
    expect(highlightsEditHref("job 1", "c002", ["c002", "c001", "c002"])).toBe(
      "/jobs/job%201/results/c002?from=highlights&clips=c002%2Cc001%2Cc002",
    );
    expect(highlightsReturnHref("job 1")).toBe(
      "/jobs/job%201/results?highlights=1",
    );
    expect(pickedClipsFromParam("c002,c001,c002")).toEqual([
      "c002",
      "c001",
      "c002",
    ]);
    expect(pickedClipsFromParam(null)).toEqual([]);
  });
});
