import { describe, expect, it } from "vitest";

import type {
  CaptionOptions,
  Candidate,
  ExportAvailability,
  HighlightsVideo,
  JobOptions,
} from "@/lib/api/types";
import {
  automaticExportRequest,
  automaticHighlightsRequest,
  automaticLayout,
  automaticLook,
  isHighlightsFor,
  normalizedCaptionOptions,
  sameCaptionOptions,
} from "@/lib/automatic-outputs";

const GREEN_TOP = {
  text_color: "#00FF00",
  stroke_color: null,
  highlight_color: null,
  placement: "top" as const,
};

const STYLES = ["classic", "bold", "karaoke", "boxed", "minimal"];

function options(overrides: Partial<JobOptions> = {}): JobOptions {
  return {
    range_start_s: null,
    range_end_s: null,
    clip_length: "auto",
    outputs: { clips: true, highlights: false },
    layout: null,
    caption_style: null,
    captions: null,
    ...overrides,
  };
}

function candidate(id: string, rank: number, start: number, end: number) {
  return {
    candidate_id: id,
    rank,
    score: 1,
    start_s: start,
    end_s: end,
    source: "both",
    n_viewer_clips: 1,
    top_signals: [],
  } as Candidate;
}

const AVAILABLE: ExportAvailability = {
  status: "available",
  reason: null,
  message: null,
  min_start_s: 0,
  max_end_s: 360,
  max_duration_s: 90,
  layouts: ["center_crop", "stacked", "fit", "screenshare"],
};

describe("automaticLook", () => {
  it("captions unless the job turned them off, when the server can caption", () => {
    expect(automaticLook(options(), true, STYLES).captions).toBe(true);
    expect(automaticLook(options({ captions: true }), true, STYLES)).toEqual({
      captions: true,
      caption_style: null,
      caption_options: null,
    });
    expect(automaticLook(options({ captions: false }), true, STYLES)).toEqual({
      captions: false,
      caption_style: null,
      caption_options: null,
    });
    expect(automaticLook(options(), false, STYLES).captions).toBe(false);
    expect(automaticLook(undefined, true, STYLES).captions).toBe(true);
  });

  it("keeps the job's style while captions are on and the server lists it", () => {
    const bold = options({ caption_style: "bold" });
    expect(automaticLook(bold, true, STYLES).caption_style).toBe("bold");
    expect(automaticLook(bold, false, STYLES).caption_style).toBeNull();
    // Not listed now: the default, classic.
    expect(automaticLook(bold, true, ["classic"]).caption_style).toBeNull();
    // An older server lists only classic; no answer from /health trusts the job.
    expect(automaticLook(bold, true, undefined).caption_style).toBeNull();
    expect(automaticLook(bold, true, null).caption_style).toBe("bold");
  });
});

describe("the job's caption options (#313)", () => {
  it("go with the automatic look while captions are on", () => {
    const styled = options({ caption_options: GREEN_TOP });
    expect(automaticLook(styled, true, STYLES).caption_options).toEqual(
      GREEN_TOP,
    );
    // Captions off, or a server that can't caption: no options, as the server's renders.
    const off = options({ captions: false, caption_options: GREEN_TOP });
    expect(automaticLook(off, true, STYLES).caption_options).toBeNull();
    expect(automaticLook(styled, false, STYLES).caption_options).toBeNull();
    expect(automaticLook(options(), true, STYLES).caption_options).toBeNull();
  });

  it("are sent with the default clip and highlights requests, so nothing renders twice", () => {
    const opts = options({ layout: "stacked", caption_options: GREEN_TOP });
    const look = automaticLook(opts, true, STYLES);
    const c001 = candidate("c001", 1, 118, 148);

    expect(
      automaticExportRequest("job_1", c001, AVAILABLE, opts, look),
    ).toMatchObject({ captions: true, caption_options: GREEN_TOP });
    expect(
      automaticHighlightsRequest("job_1", [c001], () => AVAILABLE, look),
    ).toMatchObject({ captions: true, caption_options: GREEN_TOP });
    // Without options the requests are exactly as before: no `caption_options` field.
    const plain = automaticLook(options(), true, STYLES);
    expect(
      automaticExportRequest("job_1", c001, AVAILABLE, options(), plain),
    ).not.toHaveProperty("caption_options");
  });

  it("compare as the server stores them: upper case, every field, null for none", () => {
    expect(
      normalizedCaptionOptions({ text_color: "#00ff00", placement: "top" }),
    ).toEqual(GREEN_TOP);
    expect(normalizedCaptionOptions({})).toBeNull();
    expect(
      normalizedCaptionOptions({ text_color: null, placement: null }),
    ).toBeNull();
    expect(
      sameCaptionOptions(
        { text_color: "#00ff00", placement: "top" },
        GREEN_TOP,
      ),
    ).toBe(true);
    expect(sameCaptionOptions(null, undefined)).toBe(true);
    expect(sameCaptionOptions(null, { placement: "center" })).toBe(false);
    // Bottom, from settings saved before #353, is the style's own height.
    const bottom = {
      placement: "bottom",
    } as unknown as Partial<CaptionOptions>;
    expect(normalizedCaptionOptions(bottom)).toBeNull();
    expect(sameCaptionOptions(null, bottom)).toBe(true);
    expect(
      normalizedCaptionOptions({ ...bottom, text_color: "#00ff00" }),
    ).toEqual({
      text_color: "#00FF00",
      stroke_color: null,
      highlight_color: null,
      placement: null,
    });
    expect(
      sameCaptionOptions(GREEN_TOP, { ...GREEN_TOP, placement: "center" }),
    ).toBe(false);
    // A dragged height (from the highlights preview) is an option of its own.
    const lower = {
      text_color: null,
      stroke_color: null,
      highlight_color: null,
      placement: null,
      placement_y: 0.75,
    };
    expect(normalizedCaptionOptions({ placement_y: 0.75 })).toEqual(lower);
    expect(normalizedCaptionOptions({ placement_y: null })).toBeNull();
    expect(normalizedCaptionOptions({ placement_y: 1.2 })).toBeNull();
    expect(
      sameCaptionOptions(
        { placement_y: 0.75 },
        { text_color: null, placement_y: 0.75 },
      ),
    ).toBe(true);
    expect(
      sameCaptionOptions({ placement_y: 0.75 }, { placement_y: 0.25 }),
    ).toBe(false);
    expect(sameCaptionOptions(null, { placement_y: null })).toBe(true);
  });
});

describe("automaticLayout", () => {
  it("is the job's layout when offered, else center crop, else the configured region", () => {
    const stacked = options({ layout: "stacked" });
    expect(automaticLayout(stacked, AVAILABLE.layouts)).toBe("stacked");
    expect(automaticLayout(options(), AVAILABLE.layouts)).toBe("center_crop");
    const region = options({ layout: "configured_region" });
    expect(automaticLayout(region, ["center_crop", "stacked"])).toBe(
      "center_crop",
    );
    expect(automaticLayout(stacked, ["configured_region"])).toBe(
      "configured_region",
    );
    expect(automaticLayout(stacked, [])).toBeNull();
  });
});

describe("automaticExportRequest", () => {
  const c001 = candidate("c001", 1, 118, 148);

  it("is the candidate's own interval with the job's look", () => {
    const opts = options({ layout: "stacked", caption_style: "bold" });
    const look = automaticLook(opts, true, STYLES);
    expect(
      automaticExportRequest("job_1", c001, AVAILABLE, opts, look),
    ).toEqual({
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "stacked",
      captions: true,
      caption_style: "bold",
    });
  });

  it("is null when the server makes no clip of it", () => {
    const look = automaticLook(options(), true, STYLES);
    const unavailable = { ...AVAILABLE, status: "unavailable" as const };
    expect(
      automaticExportRequest("job_1", c001, unavailable, options(), look),
    ).toBeNull();
    const long = candidate("c009", 9, 0, 100);
    expect(
      automaticExportRequest("job_1", long, AVAILABLE, options(), look),
    ).toBeNull();
  });
});

describe("automaticHighlightsRequest", () => {
  const top = [
    candidate("c001", 1, 118, 148),
    candidate("c002", 2, 251.5, 276.5),
    candidate("c003", 3, 40, 62),
  ];

  it("joins the top moments in stream order with the job's look", () => {
    expect(
      automaticHighlightsRequest("job_1", top, () => AVAILABLE, {
        captions: true,
        caption_style: "karaoke",
      }),
    ).toEqual({
      job_id: "job_1",
      segments: [
        { candidate_id: "c003", start_s: 40, end_s: 62 },
        { candidate_id: "c001", start_s: 118, end_s: 148 },
        { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
      ],
      order: "chronological",
      captions: true,
      caption_style: "karaoke",
    });
  });

  it("leaves out moments that can't be exported, and is null without any", () => {
    const look = { captions: false, caption_style: null };
    const only = automaticHighlightsRequest(
      "job_1",
      top,
      (c) =>
        c.candidate_id === "c002"
          ? { ...AVAILABLE, status: "unavailable" }
          : AVAILABLE,
      look,
    );
    expect(only?.segments?.map((s) => s.candidate_id)).toEqual([
      "c003",
      "c001",
    ]);
    expect(only).not.toHaveProperty("caption_style");
    expect(
      automaticHighlightsRequest(
        "job_1",
        top,
        () => ({ ...AVAILABLE, status: "unavailable" }),
        look,
      ),
    ).toBeNull();
    // Bounds not loaded yet count as exportable.
    expect(
      automaticHighlightsRequest("job_1", top, () => undefined, look)?.segments,
    ).toHaveLength(3);
  });

  it("stays within the 15-minute limit, dropping the lowest ranked", () => {
    const long = Array.from({ length: 12 }, (_, i) =>
      candidate(`c${i}`, i + 1, i * 100, i * 100 + 90),
    );
    const request = automaticHighlightsRequest("job_1", long, () => undefined, {
      captions: false,
      caption_style: null,
    });
    expect(request?.segments).toHaveLength(10);
  });
});

describe("isHighlightsFor", () => {
  const request = automaticHighlightsRequest(
    "job_1",
    [candidate("c001", 1, 118, 148)],
    () => AVAILABLE,
    { captions: true, caption_style: null },
  )!;
  const video = {
    highlights_id: "hl_1",
    job_id: "job_1",
    video_id: "9000000001",
    segments: [{ candidate_id: "c001", start_s: 118, end_s: 148 }],
    order: "chronological",
    captions: true,
    caption_style: "classic",
  } as HighlightsVideo;

  it("matches the render the server would return for the request", () => {
    expect(isHighlightsFor(video, request)).toBe(true);
    expect(isHighlightsFor({ ...video, caption_style: "bold" }, request)).toBe(
      false,
    );
    expect(isHighlightsFor({ ...video, order: "rank" }, request)).toBe(false);
    // With captions on, the caption options count too (#313).
    expect(
      isHighlightsFor({ ...video, caption_options: GREEN_TOP }, request),
    ).toBe(false);
    expect(
      isHighlightsFor(
        { ...video, caption_options: GREEN_TOP },
        {
          ...request,
          caption_options: { text_color: "#00ff00", placement: "top" },
        },
      ),
    ).toBe(true);
    expect(
      isHighlightsFor(
        { ...video, captions: false, caption_options: GREEN_TOP },
        { ...request, captions: false },
      ),
    ).toBe(true);
    expect(
      isHighlightsFor(
        { ...video, segments: [{ ...video.segments[0], start_s: 117 }] },
        request,
      ),
    ).toBe(false);
    // A custom play order is matched as sent (§ 7.1).
    expect(
      isHighlightsFor(
        { ...video, order: "custom" },
        { ...request, order: "custom" },
      ),
    ).toBe(true);
  });
});
