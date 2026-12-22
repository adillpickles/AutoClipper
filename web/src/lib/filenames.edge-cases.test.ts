import { describe, expect, it } from "vitest";

import {
  buildClipFilename,
  buildHighlightsFilename,
  deduplicateFilename,
  formatOffsetHms,
  formatVodDate,
  sanitizeFilenameComponent,
} from "./filenames";

describe("filename sanitization under hostile titles", () => {
  it("keeps unicode letters and marks, and never leaves broken surrogates", () => {
    expect(sanitizeFilenameComponent("Café 加藤純一")).toBe("Café-加藤純一");
    expect(sanitizeFilenameComponent("e\u0301clair")).toBe("éclair");
    expect(sanitizeFilenameComponent("e\u200b\u0301clair")).toBe("éclair");
    expect(sanitizeFilenameComponent("🎮🔥")).toBe("clip");
    expect(sanitizeFilenameComponent("  ...---___  ")).toBe("clip");
    expect(sanitizeFilenameComponent("\u202eevil\x00name")).toBe("evil-name");
  });

  it("bounds multi-byte components to maxBytes on code point boundaries", () => {
    const long = "加".repeat(60);
    const bounded = sanitizeFilenameComponent(long, "clip", 20);
    expect(new TextEncoder().encode(bounded).length).toBeLessThanOrEqual(20);
    expect(bounded).toBe("加".repeat(6));
    // A 4-byte letter repeated should be cut whole, not split into a lone surrogate.
    const fourByte = sanitizeFilenameComponent("𠀀".repeat(10), "clip", 10);
    expect(fourByte).toBe("𠀀".repeat(2));
    expect(fourByte.isWellFormed()).toBe(true);
  });

  it("guards Windows reserved names with extensions and small budgets", () => {
    expect(sanitizeFilenameComponent("CON.txt")).toBe("CON-txt");
    expect(sanitizeFilenameComponent("nul")).toBe("_nul");
    expect(sanitizeFilenameComponent("COM1")).toBe("_COM1");
    expect(sanitizeFilenameComponent("con", "clip", 3)).toBe("_co");
    expect(sanitizeFilenameComponent("con", "clip", 4)).toBe("_con");
  });

  it("sanitizes the fallback too and never returns an empty name", () => {
    expect(sanitizeFilenameComponent("!!!", "CON")).toBe("_CON");
    expect(sanitizeFilenameComponent("", "!!!")).toBe("clip");
    expect(sanitizeFilenameComponent("", "", 4)).toBe("clip");
  });
});

describe("filename parts and clip names", () => {
  it("formats UTC dates and offsets including large and invalid values", () => {
    expect(formatVodDate("2026-10-13T02:30:00+05:00")).toBe("2026-10-12");
    expect(formatVodDate("2026-10-12T23:59:59-02:00")).toBe("2026-10-13");
    expect(formatVodDate("junk")).toBe("unknown-date");
    expect(formatVodDate(undefined)).toBe("unknown-date");
    expect(formatOffsetHms(0)).toBe("00-00-00");
    expect(formatOffsetHms(59.99)).toBe("00-00-59");
    expect(formatOffsetHms(360000)).toBe("100-00-00");
    for (const value of [-1, Number.NaN, Infinity, -Infinity]) {
      expect(formatOffsetHms(value)).toBe("00-00-00");
    }
  });

  it("bounds long clip filenames to maxBytes and keeps the extension", () => {
    const name = buildClipFilename({
      channel: "ExtremelyLongStreamerName".repeat(4),
      createdAt: "2026-10-12T18:00:00Z",
      title: "A very long moment title 加藤純一 ".repeat(10),
      rank: 1,
      startS: 118.9,
      fallbackId: "9000000001",
    });
    expect(name.endsWith(".mp4")).toBe(true);
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(200);
    expect(name).not.toContain("undefined");
    expect(name).not.toContain("NaN");
  });

  it("handles tiny clip filename budgets without returning an empty stem", () => {
    for (const maxBytes of [20, 30, 40, 60]) {
      const name = buildClipFilename({
        channel: "user_001",
        createdAt: "2026-10-12T18:00:00Z",
        title: "Loud audio & laughing chat",
        rank: 1,
        startS: 118,
        fallbackId: "9000000001",
        maxBytes,
      });
      expect(name.endsWith(".mp4")).toBe(true);
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(
        maxBytes,
      );
    }
  });

  it("bounds long highlights filenames and refuses impossible budgets", () => {
    const name = buildHighlightsFilename({
      channel: "加".repeat(80),
      createdAt: "2026-10-12T18:00:00Z",
      fallbackId: "9000000001",
    });
    expect(name.endsWith("_2026-10-12_highlights.mp4")).toBe(true);
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(200);
    expect(() =>
      buildHighlightsFilename({
        channel: "User",
        createdAt: "2026-10-12T18:00:00Z",
        fallbackId: "vod",
        maxBytes: 24,
      }),
    ).toThrow(RangeError);
  });

  it("guards a reserved channel name in highlights filenames too", () => {
    const name = buildHighlightsFilename({
      channel: "CON",
      createdAt: "2026-10-12T18:00:00Z",
      fallbackId: "9000000001",
    });
    expect(name.startsWith("_CON_")).toBe(true);
  });
});

describe("deduplicateFilename under many collisions", () => {
  it("keeps going past _9 and preserves the extension within maxBytes", () => {
    const used = new Set<string>();
    const names: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      names.push(deduplicateFilename("Clip.MP4", used));
    }
    expect(new Set(names).size).toBe(30);
    expect(names[0]).toBe("Clip.MP4");
    expect(names[1]).toBe("Clip_2.MP4");
    expect(names[29]).toBe("Clip_30.MP4");

    const bounded = deduplicateFilename(
      "a_very_long_name_that_should_be_truncated_before_the_suffix.mp4",
      new Set([
        "a_very_long_name_that_should_be_truncated_before_the_suffix.mp4".toLowerCase(),
      ]),
      40,
    );
    expect(bounded.endsWith("_2.mp4")).toBe(true);
    expect(new TextEncoder().encode(bounded).length).toBeLessThanOrEqual(40);
  });

  it("handles names without an extension and dotfiles", () => {
    const used = new Set<string>();
    expect(deduplicateFilename("clip", used)).toBe("clip");
    expect(deduplicateFilename("CLIP", used)).toBe("CLIP_2");
    expect(deduplicateFilename(".mp4", used)).toBe(".mp4");
    expect(deduplicateFilename(".MP4", used)).toBe(".MP4_2");
  });
});
