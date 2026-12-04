import { describe, expect, it } from "vitest";

import { formatLocalDate, formatTime, parseTime } from "./format";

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
