import { describe, expect, it } from "vitest";

import type {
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
  captionFields,
  isHighlightsFor,
  normalizedCaptionOptions,
  sameCaptionOptions,
} from "./automatic-outputs";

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
    n_viewer_clips: 0,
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

describe("automatic caption options normalization", () => {
  it("treats whitespace-only colors and empty placements as unset", () => {
    expect(normalizedCaptionOptions({ text_color: "   " })).toBeNull();
    expect(
      normalizedCaptionOptions({
        placement: "" as unknown as "top",
      }),
    ).toBeNull();
    expect(
      normalizedCaptionOptions({
        text_color: " #00ff00 ",
        placement: " top " as unknown as "top",
      }),
    ).toEqual({
      text_color: "#00FF00",
      stroke_color: null,
      highlight_color: null,
      placement: "top",
    });
    expect(sameCaptionOptions({ text_color: "   " }, null)).toBe(true);
    expect(sameCaptionOptions({ text_color: "   " }, {})).toBe(true);
  });

  it("keeps unknown placements as given and bottom as none", () => {
    expect(
      normalizedCaptionOptions({
        placement: "left" as unknown as "top",
      }),
    ).toMatchObject({ placement: "left" });
    expect(
      normalizedCaptionOptions({
        placement: "bottom" as unknown as "top",
      }),
    ).toBeNull();
  });
});

describe("automatic look and layout edge cases", () => {
  it("handles empty style lists, unknown styles and missing options", () => {
    expect(automaticLook(undefined, true, STYLES)).toEqual({
      captions: true,
      caption_style: null,
      caption_options: null,
    });
    expect(automaticLook(options(), true, [])).toEqual({
      captions: true,
      caption_style: null,
      caption_options: null,
    });
    expect(
      automaticLook(options({ caption_style: "neon" as never }), true, ["neon"])
        .caption_style,
    ).toBeNull();
    expect(
      automaticLook(
        options({
          captions: true,
          caption_options: {
            text_color: "#00ff00",
            stroke_color: null,
            highlight_color: null,
            placement: null,
          },
        }),
        false,
        STYLES,
      ),
    ).toEqual({
      captions: false,
      caption_style: null,
      caption_options: null,
    });
    expect(captionFields({ captions: false, caption_style: null })).toEqual({});
    const red = {
      text_color: "#FF0000",
      stroke_color: null,
      highlight_color: null,
      placement: null,
    };
    expect(
      captionFields({
        captions: true,
        caption_style: null,
        caption_options: red,
      }),
    ).toEqual({ caption_options: red });
  });

  it("falls back through offered layouts and ignores unknown ones", () => {
    expect(
      automaticLayout(options({ layout: "stacked" as never }), [
        "center_crop",
        "fit",
      ]),
    ).toBe("center_crop");
    expect(
      automaticLayout(options({ layout: "hologram" as never }), [
        "configured_region",
      ]),
    ).toBe("configured_region");
    expect(automaticLayout(options(), ["configured_region"])).toBe(
      "configured_region",
    );
    expect(automaticLayout(options(), ["hologram", "stacked"])).toBeNull();
    expect(automaticLayout(undefined, [])).toBeNull();
  });
});

describe("automatic export and highlights bounds", () => {
  const look = automaticLook(options(), true, STYLES);

  it("skips candidates outside the server's export bounds or with no duration", () => {
    const inside = candidate("c1", 1, 118, 148);
    expect(
      automaticExportRequest("job_1", inside, AVAILABLE, options(), look),
    ).not.toBeNull();
    expect(
      automaticExportRequest(
        "job_1",
        candidate("c2", 2, 10, 40),
        { ...AVAILABLE, min_start_s: 100 },
        options(),
        look,
      ),
    ).toBeNull();
    expect(
      automaticExportRequest(
        "job_1",
        candidate("c3", 3, 300, 400),
        { ...AVAILABLE, max_end_s: 360 },
        options(),
        look,
      ),
    ).toBeNull();
    expect(
      automaticExportRequest(
        "job_1",
        candidate("c4", 4, 50, 50),
        AVAILABLE,
        options(),
        look,
      ),
    ).toBeNull();
    expect(
      automaticExportRequest(
        "job_1",
        candidate("c5", 5, 60, 40),
        AVAILABLE,
        options(),
        look,
      ),
    ).toBeNull();
  });

  it("leaves malformed moments out of highlights even when bounds are unknown", () => {
    const good = candidate("c1", 1, 10, 30);
    const reversed = candidate("c2", 2, 50, 40);
    const request = automaticHighlightsRequest(
      "job_1",
      [good, reversed],
      () => undefined,
      { captions: false, caption_style: null },
    );
    expect(request?.segments).toEqual([
      { candidate_id: "c1", start_s: 10, end_s: 30 },
    ]);
    expect(
      automaticHighlightsRequest("job_1", [reversed], () => undefined, {
        captions: false,
        caption_style: null,
      }),
    ).toBeNull();
  });

  it("allows exactly 900 seconds and 20 segments, then drops the rest", () => {
    const lookOff = { captions: false, caption_style: null };
    const tenAt90 = Array.from({ length: 10 }, (_, i) =>
      candidate(`c${i}`, i + 1, i * 100, i * 100 + 90),
    );
    expect(
      automaticHighlightsRequest("job_1", tenAt90, () => undefined, lookOff)
        ?.segments,
    ).toHaveLength(10);
    const eleven = [...tenAt90, candidate("c10", 11, 1000, 1000.1)];
    const exact = automaticHighlightsRequest(
      "job_1",
      eleven,
      () => undefined,
      lookOff,
    );
    expect(exact?.segments).toHaveLength(10);
    const over = automaticHighlightsRequest(
      "job_1",
      [
        ...Array.from({ length: 10 }, (_, i) =>
          candidate(`c${i}`, i + 1, i * 100, i * 100 + 90),
        ),
        candidate("c10", 11, 1000, 1001),
      ],
      () => undefined,
      lookOff,
    );
    expect(over?.segments).toHaveLength(10);

    const twentyOne = Array.from({ length: 21 }, (_, i) =>
      candidate(`c${i}`, i + 1, i * 10, i * 10 + 5),
    );
    expect(
      automaticHighlightsRequest("job_1", twentyOne, () => undefined, lookOff)
        ?.segments,
    ).toHaveLength(20);
  });
});

describe("isHighlightsFor edge cases", () => {
  const request = automaticHighlightsRequest(
    "job_1",
    [candidate("c1", 1, 118, 148)],
    () => AVAILABLE,
    { captions: true, caption_style: null },
  )!;
  const video = {
    highlights_id: "hl_1",
    job_id: "job_1",
    video_id: "9000000001",
    segments: [{ candidate_id: "c1", start_s: 118, end_s: 148 }],
    order: "chronological",
    captions: true,
    caption_style: "classic",
  } as HighlightsVideo;

  it("handles omitted request fields and legacy caption options", () => {
    expect(isHighlightsFor(video, { job_id: "job_1" })).toBe(false);
    expect(
      isHighlightsFor(
        { ...video, captions: false, caption_style: null },
        {
          job_id: "job_1",
          segments: video.segments,
          order: "chronological",
          captions: false,
        },
      ),
    ).toBe(true);
    expect(
      isHighlightsFor(
        { ...video, caption_options: null },
        {
          ...request,
          caption_options: { placement: "bottom" as never },
        },
      ),
    ).toBe(true);
    expect(
      isHighlightsFor(
        { ...video, segments: [...video.segments, video.segments[0]] },
        request,
      ),
    ).toBe(false);
  });
});
