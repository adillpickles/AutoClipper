import { describe, expect, it } from "vitest";

import {
  analysisRange,
  formatLocalDate,
  formatSpan,
  formatTime,
  formatTimeAgo,
  parseTime,
  rankedRange,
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

  it("dates the same moment by each zone's own calendar", () => {
    const iso = "2026-12-04T00:42:00Z";
    expect(formatLocalDate(iso, "America/New_York")).toBe("Dec 3, 2026");
    expect(formatLocalDate(iso, "UTC")).toBe("Dec 4, 2026");
    expect(formatLocalDate("2026-11-26T15:02:00Z", "Asia/Tokyo")).toBe(
      "Nov 27, 2026",
    );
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

  it("keeps a requested range inside the VOD, and drops one that covers all of it", () => {
    // Asked for 2:00–2:46:40 of a 6-minute VOD: the worker ranks 2:00–6:00.
    expect(analysisRange({ range_start_s: 120, range_end_s: 10000 }, 360)).toBe(
      "2:00–6:00 (4 min)",
    );
    expect(
      analysisRange({ range_start_s: null, range_end_s: 10000 }, 360),
    ).toBeNull();
    expect(
      analysisRange({ range_start_s: 0, range_end_s: 360 }, 360),
    ).toBeNull();
  });

  it("prefers the result's own ranked range to the job's request", () => {
    const options = { range_start_s: 120, range_end_s: 10000 };
    expect(
      rankedRange({ analysis_range: { start_s: 120, end_s: 300 } }, options),
    ).toEqual({ range_start_s: 120, range_end_s: 300 });
    expect(rankedRange({}, options)).toEqual(options);
    expect(rankedRange({ analysis_range: null }, undefined)).toBeNull();
  });

  it("says a span in words", () => {
    expect(formatSpan(45)).toBe("45 s");
    expect(formatSpan(1200)).toBe("20 min");
    expect(formatSpan(3900)).toBe("1 h 5 min");
  });
});

describe("formatTimeAgo", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  it.each([
    [0, "Just now"],
    [20 / 1440, "Just now"],
    [1 / 24, "1 hour ago"],
    [23 / 24, "23 hours ago"],
    [1, "1 day ago"],
    [6, "6 days ago"],
    [13, "13 days ago"],
    [14, "2 weeks ago"],
    [21, "3 weeks ago"],
    [30, "1 month ago"],
    [335, "11 months ago"],
    [365, "1 year ago"],
    [1100, "3 years ago"],
  ])("says %d days as %s", (days, text) => {
    const then = new Date(now.getTime() - days * 86_400_000);
    expect(formatTimeAgo(then.toISOString(), now)).toBe(text);
  });

  it("keeps what isn't a date", () => {
    expect(formatTimeAgo("soon", now)).toBe("soon");
  });
});
