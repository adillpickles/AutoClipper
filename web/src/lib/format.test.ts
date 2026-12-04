import { describe, expect, it } from "vitest";

import {
  analysisRange,
  formatLocalDate,
  formatSpan,
  formatTime,
  parseTime,
} from "./format";

describe("parseTime", () => {
  it("reads h:mm:ss, m:ss and plain seconds", () => {
    expect(parseTime("1:00:55")).toBe(3655);
    expect(parseTime("45:01")).toBe(2701);
    expect(parseTime("2701.22")).toBeCloseTo(2701.22);
    expect(parseTime(" 0:07 ")).toBe(7);
    expect(parseTime("45:05.5")).toBe(2705.5);
  });

  it("refuses what isn't a time", () => {
    for (const text of [
      "",
      "soon",
      "1:60",
      "1:00:60",
      "-5",
      "1::2",
      "1:2:3:4",
    ]) {
      expect(parseTime(text)).toBeNull();
    }
  });

  it("reads back what formatTime shows", () => {
    for (const seconds of [0, 59, 61, 3599, 3600, 7873]) {
      expect(parseTime(formatTime(seconds))).toBe(seconds);
    }
  });
});

describe("formatLocalDate", () => {
  it("dates a moment in the viewer's own time zone", () => {
    // 00:42 UTC on Dec 4 is still Dec 3 west of Greenwich: whatever the zone, it matches the
    // local calendar date, not the UTC one.
    const iso = "2026-12-04T00:42:00Z";
    const local = new Date(iso);
    const expected = local.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    expect(formatLocalDate(iso)).toBe(expected);
  });

  it("gives back text that isn't a date", () => {
    expect(formatLocalDate("soon")).toBe("soon");
  });
});

describe("analysisRange", () => {
  it("names a part of the VOD, and nothing for the whole stream", () => {
    expect(
      analysisRange({ range_start_s: 1800, range_end_s: 3000 }, 18202),
    ).toBe("30:00–50:00 (20 min)");
    expect(analysisRange({ range_start_s: 600, range_end_s: null }, 4200)).toBe(
      "10:00–1:10:00 (1 h)",
    );
    expect(analysisRange({ range_start_s: null, range_end_s: 90 }, 4200)).toBe(
      "0:00–1:30 (2 min)",
    );
    expect(analysisRange({ range_start_s: 600, range_end_s: null }, null)).toBe(
      "from 10:00",
    );
    expect(
      analysisRange({ range_start_s: null, range_end_s: null }, 4200),
    ).toBeNull();
    expect(analysisRange(undefined, 4200)).toBeNull();
  });

  it("says a span in words", () => {
    expect(formatSpan(45)).toBe("45 s");
    expect(formatSpan(1200)).toBe("20 min");
    expect(formatSpan(3900)).toBe("1 h 5 min");
  });
});
