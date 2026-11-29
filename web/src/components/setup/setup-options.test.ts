import { describe, expect, it } from "vitest";

import type { Profile } from "@/lib/api/types";
import { BUILTIN_PROFILES, serverCapabilities } from "@/lib/profiles";

import {
  applyProfile,
  draftFromProfile,
  draftOptions,
  formatClock,
  formatSpan,
  hasOutput,
  jobRequest,
  matchesProfile,
  parseClock,
  rangeEditable,
  summaryItems,
  withRangeEnd,
  withRangeMoved,
  withRangeStart,
} from "./setup-options";

const FULL = serverCapabilities({
  status: "ok",
  schema_version: "1.2",
  job_runner: "mock",
  captions_available: true,
  caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
  layouts: ["center_crop", "stacked", "fit", "screenshare"],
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
      layout: "stacked",
      captions: true,
      captionStyle: "classic",
    });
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

  it("keeps the range when another profile is applied, and tracks edits", () => {
    let draft = withRangeStart(draftFromProfile(CLIPS, FULL, HOUR), 600, HOUR);
    expect(matchesProfile(draft, CLIPS, FULL)).toBe(true);
    draft = { ...draft, highlights: true };
    expect(matchesProfile(draft, CLIPS, FULL)).toBe(false);
    draft = applyProfile(draft, HIGHLIGHTS, FULL);
    expect(draft).toMatchObject({
      rangeStartS: 600,
      clips: false,
      highlights: true,
    });
    expect(matchesProfile(draft, HIGHLIGHTS, FULL)).toBe(true);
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
    expect(parseClock("1:75")).toBeNull();
    expect(parseClock("soon")).toBeNull();
    expect(parseClock("")).toBeNull();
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

  it("carries the range, the options and the video source", () => {
    let draft = draftFromProfile(CLIPS, FULL, HOUR);
    draft = withRangeEnd(withRangeStart(draft, 120, HOUR), 900, HOUR);
    draft = {
      ...draft,
      clipLength: "long",
      layout: "fit",
      captionStyle: "bold",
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

describe("summaryItems", () => {
  it("lists the range, length and outputs", () => {
    const draft = withRangeEnd(
      withRangeStart(draftFromProfile(BOTH, FULL, 4 * HOUR), 3720, 4 * HOUR),
      12600,
      4 * HOUR,
    );
    expect(summaryItems(draft)).toEqual([
      { label: "Range", value: "1:02:00–3:30:00" },
      { label: "Length", value: "2h 28m" },
      { label: "Clips", value: "Top 10 · Auto" },
      { label: "Layout", value: "Split facecam" },
      { label: "Captions", value: "Classic" },
      { label: "Highlights", value: "On" },
    ]);
  });

  it("drops the layout without clips and says when nothing is on", () => {
    const draft = {
      ...draftFromProfile(HIGHLIGHTS, FULL, 360),
      captions: false,
    };
    expect(summaryItems(draft).map((item) => item.label)).not.toContain(
      "Layout",
    );
    expect(summaryItems(draft)).toContainEqual({
      label: "Captions",
      value: "Off",
    });
    expect(hasOutput(draft)).toBe(true);
    expect(hasOutput({ ...draft, highlights: false })).toBe(false);
  });
});
