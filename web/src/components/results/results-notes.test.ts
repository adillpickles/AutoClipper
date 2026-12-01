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
  note = "A note from the server.",
): FallbackClip {
  return {
    rank,
    export: { layout, effective_layout: effective, layout_note: note },
  };
}

const PRESET =
  "No facecam found in this part of the stream, so this clip uses the channel's saved facecam position.";
const STYLE =
  "The caption style this analysis asked for isn't available on this server now, so this clip uses classic captions.";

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
    expect(layoutFallbackMessages([fellBack(1, "screenshare", "fit")])).toEqual(
      ["No facecam was found in clip 1, so it shows the whole frame."],
    );
  });

  it("claims no cause for any other fallback: clips with the same note share one entry", () => {
    expect(
      layoutFallbackMessages([
        fellBack(2, "stacked", "stacked", PRESET),
        fellBack(3, "stacked", "center_crop"),
        fellBack(4, "stacked", "stacked", STYLE),
        fellBack(5, "stacked", "stacked", PRESET),
        fellBack(6, "stacked", "stacked", PRESET),
        fellBack(7, "configured_region", "center_crop", STYLE),
      ]),
    ).toEqual([
      "No facecam was found in clip 3, so it uses a center crop.",
      `Clips 2, 5 and 6: ${PRESET}`,
      `Clips 4 and 7: ${STYLE}`,
    ]);
  });

  it("never calls a caption-style fallback on a stacked job an estimated facecam", () => {
    const [message] = layoutFallbackMessages([
      fellBack(4, "stacked", "stacked", STYLE),
    ]);
    expect(message).toBe(`Clip 4: ${STYLE}`);
    expect(message).not.toMatch(/estimated/);
  });

  it("stays neutral when a clip has no note", () => {
    expect(
      layoutFallbackMessages([fellBack(8, "fit", "center_crop", "")]),
    ).toEqual([
      "Clip 8 looks a little different from what this analysis asked for. Open it to see why.",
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
