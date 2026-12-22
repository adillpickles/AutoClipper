import { describe, expect, it } from "vitest";

import {
  analysisRange,
  formatBroadcastDate,
  formatBytes,
  formatDateTime,
  formatLocalDate,
  formatSpan,
  formatTime,
  formatViewCount,
  localFileName,
  parseTime,
  rankedRange,
} from "./format";

describe("formatTime and formatSpan under hostile numbers", () => {
  it("formats zero, negative and fractional durations", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(-5)).toBe("0:00");
    expect(formatTime(59.99)).toBe("0:59");
    expect(formatTime(3600)).toBe("1:00:00");
    expect(formatTime(86400)).toBe("24:00:00");
    expect(formatTime(90061)).toBe("25:01:01");
  });

  it("treats non-finite durations as zero instead of printing NaN", () => {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      expect(formatTime(value)).toBe("0:00");
      expect(formatSpan(value)).toBe("0 s");
    }
  });

  it("formats spans across rounding boundaries", () => {
    expect(formatSpan(0)).toBe("0 s");
    expect(formatSpan(-1)).toBe("0 s");
    expect(formatSpan(59.4)).toBe("59 s");
    expect(formatSpan(59.6)).toBe("1 min");
    expect(formatSpan(89)).toBe("1 min");
    expect(formatSpan(90)).toBe("2 min");
    expect(formatSpan(3599)).toBe("1 h");
    expect(formatSpan(3600)).toBe("1 h");
    expect(formatSpan(3900)).toBe("1 h 5 min");
  });
});

describe("parseTime hostile input", () => {
  it("accepts documented shapes and trims whitespace", () => {
    expect(parseTime("0")).toBe(0);
    expect(parseTime(" 59:59 ")).toBe(3599);
    expect(parseTime("1:00:00")).toBe(3600);
    expect(parseTime("0:00.5")).toBe(0.5);
    expect(parseTime("1:02:03.4")).toBe(3723.4);
  });

  it("rejects out-of-range parts, signs, empty text and non-ASCII digits", () => {
    for (const text of [
      "",
      " ",
      "-1",
      "+1",
      "1:60",
      "1:60:00",
      "1:00:60",
      "1::2",
      "1:2:3:4",
      "1:2:3:4:5",
      "1.",
      ".5",
      "1e3",
      "١٢",
    ]) {
      expect(parseTime(text)).toBeNull();
    }
  });

  it("does not overflow to Infinity on a very long digit string", () => {
    expect(parseTime("9".repeat(400))).toBeNull();
    expect(parseTime(`1:${"9".repeat(400)}`)).toBeNull();
  });
});

describe("date formatting", () => {
  it("passes invalid dates through unchanged", () => {
    expect(formatBroadcastDate("not a date")).toBe("not a date");
    expect(formatDateTime("not a date")).toBe("not a date");
    expect(formatLocalDate("not a date")).toBe("not a date");
  });

  it("formats UTC midnight and boundary dates in UTC", () => {
    expect(formatBroadcastDate("2026-10-19T00:00:00Z")).toBe("Oct 19, 2026");
    expect(formatDateTime("2026-10-19T00:00:00Z")).toBe(
      "Oct 19, 2026 · 00:00 UTC",
    );
    expect(formatDateTime("2026-12-31T23:59:59Z")).toBe(
      "Dec 31, 2026 · 23:59 UTC",
    );
    expect(formatLocalDate("2026-12-04T00:42:00Z", "America/New_York")).toBe(
      "Dec 3, 2026",
    );
  });
});

describe("view counts and byte sizes", () => {
  it("promotes rounding boundaries instead of showing 1000K or 1024 B", () => {
    expect(formatViewCount(0)).toBe("0 views");
    expect(formatViewCount(1)).toBe("1 view");
    expect(formatViewCount(1.9)).toBe("1 view");
    expect(formatViewCount(2)).toBe("2 views");
    expect(formatViewCount(9999)).toBe("9,999 views");
    expect(formatViewCount(10000)).toBe("10K views");
    expect(formatViewCount(12400)).toBe("12.4K views");
    expect(formatViewCount(999949)).toBe("999.9K views");
    expect(formatViewCount(999950)).toBe("1M views");
    expect(formatViewCount(999999)).toBe("1M views");
    expect(formatViewCount(1000000)).toBe("1M views");
    expect(formatViewCount(1500000)).toBe("1.5M views");
    for (const value of [-1, Number.NaN, Infinity]) {
      expect(formatViewCount(value)).toBe("0 views");
    }
  });

  it("promotes byte sizes across unit boundaries and handles non-finite values", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(0.4)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1023.4)).toBe("1023 B");
    expect(formatBytes(1023.6)).toBe("1 KB");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1048575)).toBe("1 MB");
    expect(formatBytes(1048576)).toBe("1 MB");
    expect(formatBytes(1073741823)).toBe("1 GB");
    expect(formatBytes(1099511627776)).toBe("1 TB");
    for (const value of [-1, Number.NaN, Infinity]) {
      expect(formatBytes(value)).toBe("0 B");
    }
  });
});

describe("analysisRange and file names", () => {
  it("ignores non-finite range bounds instead of printing NaN", () => {
    expect(
      analysisRange({ range_start_s: Number.NaN, range_end_s: null }, 3600),
    ).toBeNull();
    expect(
      analysisRange({ range_start_s: 100, range_end_s: Number.NaN }, null),
    ).toBe("from 1:40");
    expect(
      analysisRange(
        { range_start_s: Number.NaN, range_end_s: Number.NaN },
        3600,
      ),
    ).toBeNull();
  });

  it("extracts basenames from local paths and treats blanks as unset", () => {
    expect(localFileName(null)).toBeNull();
    expect(localFileName("")).toBeNull();
    expect(localFileName("   ")).toBeNull();
    expect(localFileName("C:\\Videos\\vod.mp4")).toBe("vod.mp4");
    expect(localFileName("/home/me/vod.mp4")).toBe("vod.mp4");
    expect(localFileName("/home/me/")).toBe("me");
    expect(localFileName("\\\\server\\share\\vod.mkv")).toBe("vod.mkv");
    expect(localFileName("/")).toBeNull();
  });

  it("prefers the result's range and handles missing options", () => {
    expect(rankedRange({ analysis_range: null }, null)).toBeNull();
    expect(rankedRange({}, undefined)).toBeNull();
    expect(rankedRange({}, { range_start_s: 5 })).toEqual({
      range_start_s: 5,
      range_end_s: null,
    });
  });
});
