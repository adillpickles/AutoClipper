import { describe, expect, it } from "vitest";

import type { CaptionPlacement, Profile } from "@/lib/api/types";
import { autoClipCount } from "@/lib/clip-count";
import { BUILTIN_PROFILES, serverCapabilities } from "@/lib/profiles";

import {
  customiseSummary,
  draftFromProfile,
  draftOptions,
  draftTone,
  analyzedRangeS,
  autoClipCountFor,
  formatClock,
  formatSpan,
  hasOutput,
  jobRequest,
  largeThumbnailUrl,
  parseClock,
  rangeEditable,
  rangeReadout,
  withClipCount,
  withClipCountStep,
  withRangeEnd,
  withRangeMoved,
  withRangeStart,
  withTone,
} from "./setup-options";

const FULL = serverCapabilities({
  status: "ok",
  schema_version: "1.2",
  job_runner: "mock",
  captions_available: true,
  caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
  layouts: ["center_crop", "stacked", "fit", "screenshare"],
  caption_options: true,
});
const [CLIPS, BOTH, HIGHLIGHTS] = BUILTIN_PROFILES;
const HOUR = 3600;

describe("draftFromProfile", () => {
  it("takes the profile's outputs over the whole VOD", () => {
    expect(draftFromProfile(BOTH, FULL, 2 * HOUR + 0.4)).toEqual({
      rangeStartS: 0,
      rangeEndS: 2 * HOUR,
      clips: true,
      highlights: true,
      clipLength: "auto",
      clipCount: undefined,
      layout: "stacked",
      captions: true,
      captionStyle: "classic",
      captionOptions: null,
    });
  });

  it("leaves a profile's caption colours out for a server that doesn't render them", () => {
    const profile: Profile = {
      ...BOTH,
      caption_options: {
        text_color: "#4ADE80",
        stroke_color: null,
        highlight_color: null,
        placement: "top",
      },
    };
    // A server from before caption options: it doesn't report them, and would refuse the field.
    const older = serverCapabilities({
      status: "ok",
      schema_version: "1.2",
      job_runner: "mock",
      captions_available: true,
    });
    const draft = draftFromProfile(profile, older, HOUR);
    expect(draft.captionOptions).toBeNull();
    expect(
      jobRequest({
        videoId: "9000000001",
        draft,
        durationS: HOUR,
        source: { kind: "none" },
      }),
    ).not.toHaveProperty("caption_options");
    // One that says it doesn't render them.
    const off = serverCapabilities({
      status: "ok",
      schema_version: "1.2",
      job_runner: "mock",
      captions_available: true,
      caption_options: false,
    });
    expect(draftFromProfile(profile, off, HOUR).captionOptions).toBeNull();
  });

  it("starts from the profile's caption colours and placement, as the server keeps them", () => {
    const profile: Profile = {
      ...BOTH,
      caption_options: {
        text_color: "#4ade80",
        stroke_color: null,
        highlight_color: null,
        placement: "top",
      },
    };
    expect(draftFromProfile(profile, FULL, HOUR).captionOptions).toEqual({
      text_color: "#4ADE80",
      stroke_color: null,
      highlight_color: null,
      placement: "top",
    });
  });

  it("starts a profile saved with the Bottom placement (before #353) at Default", () => {
    const profile: Profile = {
      ...BOTH,
      caption_options: {
        text_color: "#4ade80",
        stroke_color: null,
        highlight_color: null,
        placement: "bottom" as unknown as CaptionPlacement,
      },
    };
    expect(draftFromProfile(profile, FULL, HOUR).captionOptions).toEqual({
      text_color: "#4ADE80",
      stroke_color: null,
      highlight_color: null,
      placement: null,
    });
    const placementOnly: Profile = {
      ...BOTH,
      caption_options: {
        text_color: null,
        stroke_color: null,
        highlight_color: null,
        placement: "bottom" as unknown as CaptionPlacement,
      },
    };
    expect(
      draftFromProfile(placementOnly, FULL, HOUR).captionOptions,
    ).toBeNull();
  });

  it("turns captions off and falls back to classic when the server can't do them", () => {
    const profile: Profile = {
      ...CLIPS,
      caption_style: "karaoke",
      layout: "fit",
    };
    const old = serverCapabilities({
      status: "ok",
      schema_version: "1.1",
      job_runner: "pipeline",
      captions_available: false,
    });
    const draft = draftFromProfile(profile, old, 600);
    expect(draft.captions).toBe(false);
    expect(draft.captionStyle).toBe("classic");
    expect(draft.layout).toBe("stacked");
  });

  it("switches what it makes and keeps the rest", () => {
    let draft = withRangeStart(draftFromProfile(CLIPS, FULL, HOUR), 600, HOUR);
    expect(draftTone(draft)).toBe("clips");
    draft = withTone(draft, "highlights");
    expect(draft).toMatchObject({
      rangeStartS: 600,
      clips: false,
      highlights: true,
      layout: "stacked",
    });
    expect(draftTone(draft)).toBe("highlights");
    expect(draftTone(withTone(draft, "both"))).toBe("both");
  });
});

describe("range", () => {
  const base = draftFromProfile(CLIPS, FULL, HOUR);

  it("keeps at least a minute between start and end", () => {
    expect(withRangeStart(base, HOUR, HOUR).rangeStartS).toBe(HOUR - 60);
    expect(withRangeStart(base, -5, HOUR).rangeStartS).toBe(0);
    const late = withRangeStart(base, 1000, HOUR);
    expect(withRangeEnd(late, 1010, HOUR).rangeEndS).toBe(1060);
    expect(withRangeEnd(late, HOUR + 99, HOUR).rangeEndS).toBe(HOUR);
    expect(withRangeEnd(base, 12.6, HOUR).rangeEndS).toBe(60);
  });

  it("slides the selection without changing its length", () => {
    const part = withRangeEnd(withRangeStart(base, 600, HOUR), 1200, HOUR);
    expect(withRangeMoved(part, 3500, HOUR)).toMatchObject({
      rangeStartS: HOUR - 600,
      rangeEndS: HOUR,
    });
    expect(withRangeMoved(part, -100, HOUR)).toMatchObject({
      rangeStartS: 0,
      rangeEndS: 600,
    });
  });

  it("can't be edited on a VOD of a minute or less", () => {
    expect(rangeEditable(60)).toBe(false);
    expect(rangeEditable(61)).toBe(true);
    const short = draftFromProfile(CLIPS, FULL, 45);
    expect(withRangeStart(short, 10, 45)).toBe(short);
  });
});

describe("clock fields", () => {
  it("formats h:mm:ss and lengths", () => {
    expect(formatClock(0)).toBe("0:00:00");
    expect(formatClock(3725.4)).toBe("1:02:05");
    expect(formatSpan(2 * HOUR + 28 * 60)).toBe("2h 28m");
    expect(formatSpan(HOUR)).toBe("1h");
    expect(formatSpan(90)).toBe("1m 30s");
    expect(formatSpan(360)).toBe("6m");
    expect(formatSpan(45)).toBe("45s");
  });

  it("parses what people type", () => {
    expect(parseClock("1:02:05")).toBe(3725);
    expect(parseClock("62:05")).toBe(3725);
    expect(parseClock(" 90 ")).toBe(90);
    expect(parseClock("1h2m5s")).toBe(3725);
    expect(parseClock("10m")).toBe(600);
    // A dot or a space as the separator, for a keyboard that leans numeric.
    expect(parseClock("1.30.00")).toBe(5400);
    expect(parseClock("1 30 00")).toBe(5400);
    expect(parseClock("90.00")).toBe(5400);
    expect(parseClock("1.75")).toBeNull();
    expect(parseClock("1..30")).toBeNull();
    expect(parseClock("1:75")).toBeNull();
    expect(parseClock("soon")).toBeNull();
    expect(parseClock("")).toBeNull();
  });
});

describe("clip count", () => {
  const base = draftFromProfile(CLIPS, FULL, 3 * HOUR);

  it("starts automatic and follows the analyzed range", () => {
    expect(analyzedRangeS(base, 3 * HOUR)).toBe(3 * HOUR);
    expect(autoClipCountFor(base, 3 * HOUR)).toBe(12);
    const ranged = withRangeEnd(
      withRangeStart(base, 0, 3 * HOUR),
      3600,
      3 * HOUR,
    );
    expect(analyzedRangeS(ranged, 3 * HOUR)).toBe(HOUR);
    expect(autoClipCountFor(ranged, 3 * HOUR)).toBe(8);
  });

  it("uses the exact analyzed duration for the Auto preview, like the backend formula", () => {
    const fractional = draftFromProfile(CLIPS, FULL, 1224.6);
    expect(analyzedRangeS(fractional, 1224.6)).toBe(1224.6);
    expect(autoClipCountFor(fractional, 1224.6)).toBe(autoClipCount(1224.6));
    expect(autoClipCountFor(fractional, 1224.6)).toBe(5);
  });

  it("steps from the shown Auto value into an explicit 1-20 count, and back", () => {
    const down = withClipCountStep(base, -1, 3 * HOUR);
    expect(down.clipCount).toBe(11);
    expect(
      withClipCountStep(withClipCount(base, 1), -1, 3 * HOUR).clipCount,
    ).toBe(1);
    expect(
      withClipCountStep(withClipCount(base, 20), 1, 3 * HOUR).clipCount,
    ).toBe(20);
    expect(withClipCount(base, 99).clipCount).toBe(20);
    expect(withClipCount(base, 0).clipCount).toBe(1);
    expect(withClipCount(base, null).clipCount).toBeNull();
  });

  it("sends clip_count only when chosen explicitly", () => {
    const auto = draftOptions(base, 3 * HOUR);
    expect(auto).not.toHaveProperty("clip_count");
    expect(draftOptions(withClipCount(base, 7), 3 * HOUR).clip_count).toBe(7);
    // Auto picked on purpose is sent, so it can replace an earlier analysis's number.
    expect(
      draftOptions(withClipCount(base, null), 3 * HOUR).clip_count,
    ).toBeNull();
  });

  it("leaves a hidden clip count out of a highlights-only job", () => {
    const highlightsOnly = withTone(withClipCount(base, 2), "highlights");
    expect(draftOptions(highlightsOnly, 3 * HOUR)).not.toHaveProperty(
      "clip_count",
    );
  });

  it("shows the count in the folded summary", () => {
    expect(customiseSummary(base, 3 * HOUR)).toContain("12 clips");
    expect(customiseSummary(withClipCount(base, 7), 3 * HOUR)).toContain(
      "7 clips",
    );
    expect(customiseSummary(base)).toContain("Auto clips");
  });
});

describe("request", () => {
  it("sends an open range as nulls so equal analyses are reused", () => {
    const draft = draftFromProfile(BOTH, FULL, 360);
    expect(draftOptions(draft, 360)).toEqual({
      range_start_s: null,
      range_end_s: null,
      clip_length: "auto",
      outputs: { clips: true, highlights: true },
      layout: "stacked",
      caption_style: "classic",
      captions: true,
    });
  });

  it("sends caption options only when there are some", () => {
    const draft = draftFromProfile(BOTH, FULL, 360);
    expect(draftOptions(draft, 360)).not.toHaveProperty("caption_options");
    expect(
      draftOptions(
        {
          ...draft,
          captionOptions: {
            text_color: "#f472b6",
            stroke_color: null,
            highlight_color: null,
            placement: null,
          },
        },
        360,
      ).caption_options,
    ).toEqual({
      text_color: "#F472B6",
      stroke_color: null,
      highlight_color: null,
      placement: null,
    });
  });

  it("carries the range, the options and the video source", () => {
    let draft = draftFromProfile(CLIPS, FULL, HOUR);
    draft = withRangeEnd(withRangeStart(draft, 120, HOUR), 900, HOUR);
    draft = {
      ...draft,
      clipLength: "long",
      layout: "fit",
      captionStyle: "bold",
      captionOptions: {
        text_color: "#22D3EE",
        stroke_color: null,
        highlight_color: "#F472B6",
        placement: "center",
      },
    };
    expect(
      jobRequest({
        videoId: "9000000001",
        draft,
        durationS: HOUR,
        source: { kind: "upload", uploadId: "upl_1" },
      }),
    ).toEqual({
      vod: "9000000001",
      video_path: null,
      upload_id: "upl_1",
      range_start_s: 120,
      range_end_s: 900,
      clip_length: "long",
      outputs: { clips: true, highlights: false },
      layout: "fit",
      caption_style: "bold",
      caption_options: {
        text_color: "#22D3EE",
        stroke_color: null,
        highlight_color: "#F472B6",
        placement: "center",
      },
      captions: true,
    });
    expect(
      jobRequest({
        videoId: "9000000001",
        draft,
        durationS: HOUR,
        source: { kind: "path", path: "C:\\Videos\\vod.mp4" },
      }),
    ).toMatchObject({ video_path: "C:\\Videos\\vod.mp4", upload_id: null });
  });
});

describe("customiseSummary", () => {
  it("sums up the layout, captions, clip length and clip count", () => {
    expect(customiseSummary(draftFromProfile(BOTH, FULL, HOUR), HOUR)).toBe(
      "8 clips, 20–45s, Split facecam, Classic captions",
    );
    expect(
      customiseSummary(
        {
          ...draftFromProfile(CLIPS, FULL, HOUR),
          captions: false,
          clipLength: "long",
          layout: "fit",
        },
        HOUR,
      ),
    ).toMatch(/^8 clips, 60–90s, (Gameplay|Full frame), No captions$/);
  });

  it("leaves out the clip options without clips", () => {
    const draft = draftFromProfile(HIGHLIGHTS, FULL, 360);
    expect(customiseSummary(draft)).toBe("Classic captions");
    expect(hasOutput(draft)).toBe(true);
    expect(hasOutput({ ...draft, highlights: false })).toBe(false);
  });
});

describe("rangeReadout", () => {
  it("says whole stream without repeating the length", () => {
    const draft = draftFromProfile(CLIPS, FULL, 4 * HOUR + 0.4);
    expect(rangeReadout(draft, 4 * HOUR + 0.4)).toEqual({
      span: "Whole stream",
      length: null,
    });
    expect(rangeReadout(draft, 4 * HOUR + 0.4, true).span).toBe("Whole video");
  });

  it("gives a part's ends and length", () => {
    const draft = withRangeEnd(
      withRangeStart(draftFromProfile(BOTH, FULL, 4 * HOUR), 3720, 4 * HOUR),
      12600,
      4 * HOUR,
    );
    expect(rangeReadout(draft, 4 * HOUR)).toEqual({
      span: "1:02:00 – 3:30:00",
      length: "2h 28m",
    });
  });
});

describe("largeThumbnailUrl", () => {
  it("asks Twitch's CDN for a bigger thumbnail and leaves other URLs alone", () => {
    expect(
      largeThumbnailUrl(
        "https://static-cdn.jtvnw.net/cf_vods/abc/thumb/thumb0-320x180.jpg",
      ),
    ).toBe(
      "https://static-cdn.jtvnw.net/cf_vods/abc/thumb/thumb0-1280x720.jpg",
    );
    expect(largeThumbnailUrl("https://example.invalid/thumb-320x180.jpg")).toBe(
      "https://example.invalid/thumb-320x180.jpg",
    );
    expect(largeThumbnailUrl(null)).toBeNull();
  });
});
