import { describe, expect, it } from "vitest";

import type { CaptionLine } from "@/lib/api/types";

import { captionAt } from "./live-caption";

const LINES: CaptionLine[] = [
  {
    text: "no way that happened",
    start_s: 10,
    end_s: 12,
    words: [
      { text: "no", start_s: 10.2, end_s: 10.5 },
      { text: "way", start_s: 10.5, end_s: 10.9 },
      { text: "that", start_s: 10.9, end_s: 11.3 },
      { text: "happened", start_s: 11.3, end_s: 12 },
    ],
  },
  { text: "plain words", start_s: 13, end_s: 14, words: [] },
];

describe("captionAt", () => {
  it("shows nothing between lines", () => {
    expect(captionAt(LINES, 9.9, "classic")).toBeNull();
    expect(captionAt(LINES, 12, "classic")).toBeNull();
    expect(captionAt(LINES, 12.5, "bold")).toBeNull();
  });

  it("lights the word being spoken, the first from the line's start", () => {
    expect(captionAt(LINES, 10, "bold")).toEqual({
      words: ["no", "way", "that", "happened"],
      lit: [0],
    });
    expect(captionAt(LINES, 10.95, "bold")?.lit).toEqual([2]);
    expect(captionAt(LINES, 11.9, "classic")?.lit).toEqual([3]);
  });

  it("lights every word spoken so far in karaoke, none before the first", () => {
    expect(captionAt(LINES, 10.1, "karaoke")?.lit).toEqual([]);
    expect(captionAt(LINES, 10.6, "karaoke")?.lit).toEqual([0, 1]);
  });

  it("splits a line without word timings into its words, none lit", () => {
    expect(captionAt(LINES, 13.5, "karaoke")).toEqual({
      words: ["plain", "words"],
      lit: [],
    });
  });
});
