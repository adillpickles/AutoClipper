import { describe, expect, it } from "vitest";

import {
  clipRanges,
  detailsBeyondGrades,
  layoutFallbackMessages,
  type FallbackClip,
} from "./results-notes";

describe("clipRanges", () => {
  it.each<[number[], string]>([
    [[3], "Clip 3"],
    [[1, 4], "Clips 1 and 4"],
    [[1, 2], "Clips 1 and 2"],
    [[2, 3, 4, 5, 6, 7, 8, 9, 10], "Clips 2–10"],
    [[5, 1, 3, 6, 7], "Clips 1, 3 and 5–7"],
    [[1, 2, 4, 4], "Clips 1, 2 and 4"],
  ])("%j reads %s", (ranks, text) => {
    expect(clipRanges(ranks)).toBe(text);
  });
});

function fellBack(
  rank: number,
  layout: string,
  effective: string | null,
): FallbackClip {
  return {
    rank,
    export: {
      layout,
      effective_layout: effective,
      layout_note: "A note from the server.",
    },
  };
}

describe("layoutFallbackMessages", () => {
  it("says plainly that no facecam was found and what the clips use instead", () => {
    const clips = Array.from({ length: 9 }, (_, i) =>
      fellBack(i + 2, "stacked", "center_crop"),
    );
    expect(layoutFallbackMessages(clips)).toEqual([
      "No facecam was found in clips 2–10, so they use a center crop.",
    ]);
    expect(
      layoutFallbackMessages([fellBack(4, "stacked", "center_crop")]),
    ).toEqual(["No facecam was found in clip 4, so it uses a center crop."]);
  });

  it("keeps each kind of fallback to one entry", () => {
    expect(
      layoutFallbackMessages([
        fellBack(1, "screenshare", "fit"),
        fellBack(2, "stacked", "stacked"),
        fellBack(3, "stacked", "center_crop"),
        fellBack(5, "configured_region", "center_crop"),
        fellBack(6, "stacked", "center_crop"),
      ]),
    ).toEqual([
      "No facecam was found in clips 3 and 6, so they use a center crop.",
      "No facecam was found in clip 1, so it shows the whole frame.",
      "The facecam's position was estimated in clip 2.",
      "Clip 5 uses a different layout or caption style than this analysis asked for. Open it to see why.",
    ]);
  });

  it("says nothing when nothing fell back", () => {
    expect(layoutFallbackMessages([])).toEqual([]);
  });
});

describe("detailsBeyondGrades", () => {
  const details = [
    { kind: "chat_rate", label: "Chat rate", detail: "6× usual (z=3.4)" },
    { kind: "chat_laugh", label: "Chat reaction", detail: "Lots of laughs" },
    { kind: "viewer_clips", label: "Viewer clips", detail: "3 viewer clips" },
  ];

  it("drops the lines a grade's note already shows", () => {
    expect(
      detailsBeyondGrades(details, [
        { reason: "Chat rate: 6× usual (z=3.4)" },
        { reason: "Clearly louder than usual" },
        { reason: "3 viewer clips" },
      ]).map((d) => d.kind),
    ).toEqual(["chat_laugh"]);
  });

  it("keeps every line when the notes are plain sentences", () => {
    expect(
      detailsBeyondGrades(details, [
        { reason: "Chat picked up clearly" },
        { reason: "Audio didn't stand out here" },
        { reason: "Viewers clipped it three times" },
      ]),
    ).toHaveLength(3);
  });
});
