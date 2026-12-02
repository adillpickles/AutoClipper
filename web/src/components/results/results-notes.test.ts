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

/** A finished clip from a server that names its note's kind (#313). */
function noted(
  rank: number,
  kind: string | null,
  effective: string,
  note: string,
  parts: FallbackClip["export"]["parts"] = null,
  layout = "stacked",
): FallbackClip {
  return {
    rank,
    export: {
      layout,
      effective_layout: effective,
      layout_note: note,
      layout_note_kind: kind,
      parts,
    },
  };
}

const NO_FACECAM =
  "No facecam found in this clip, so it's framed on the gameplay.";
const CAMERA =
  "The streamer's camera fills the screen in this clip, so it's framed on them.";
const PART =
  "The facecam is shown while it's on screen; the rest of the clip is framed on the streamer's camera or the gameplay.";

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

  it("says how clips were framed in plain words, from the note's kind (#313)", () => {
    const gameplay = [{ start_s: 0, end_s: 30, kind: "gameplay" }];
    const cameraThenGameplay = [
      { start_s: 0, end_s: 12, kind: "full_camera" },
      { start_s: 12, end_s: 30, kind: "gameplay" },
    ];
    expect(
      layoutFallbackMessages([
        noted(2, "no_facecam", "center_crop", NO_FACECAM, gameplay),
        noted(3, "no_facecam", "center_crop", NO_FACECAM, gameplay),
        noted(4, "no_facecam", "center_crop", NO_FACECAM, gameplay),
        noted(5, "facecam_part", "stacked", PART),
        noted(7, "full_camera", "center_crop", CAMERA),
        noted(
          8,
          "no_facecam",
          "center_crop",
          "Isn't on screen.",
          cameraThenGameplay,
        ),
        noted(9, "no_facecam", "fit", "None found.", null, "screenshare"),
      ]),
    ).toEqual([
      "No facecam was on screen in clips 2–4, so they're framed on the middle of the picture.",
      "The facecam isn't on screen in clip 8, so it's framed on the streamer's camera and the gameplay.",
      "No facecam was found in clip 9, so it shows the whole frame.",
      "The whole frame is the streamer's camera in clip 7, so it's framed on the streamer.",
      "The facecam is on screen only for part of clip 5, so the rest of it is framed on the streamer's camera or the gameplay.",
    ]);
    expect(
      layoutFallbackMessages([
        noted(1, "full_camera", "center_crop", CAMERA),
        noted(6, "full_camera", "fit", CAMERA, null, "screenshare"),
        noted(3, "facecam_part", "stacked", PART),
        noted(4, "facecam_part", "stacked", PART),
      ]),
    ).toEqual([
      "The whole frame is the streamer's camera in clips 1 and 6, so they're framed on the streamer.",
      "The facecam is on screen only for part of clips 3 and 4, so the rest of each is framed on the streamer's camera or the gameplay.",
    ]);
  });

  it("reads an export saved before the kinds (null) as an older server's", () => {
    const before = (rank: number) =>
      noted(
        rank,
        null,
        "center_crop",
        "No facecam found in this part of the stream, so this clip is a center crop.",
        null,
      );
    expect(layoutFallbackMessages([before(2), before(3), before(4)])).toEqual([
      "No facecam was found in clips 2–4, so they use a center crop.",
    ]);
  });

  it("groups notes of other kinds, or none, by what the server says", () => {
    expect(
      layoutFallbackMessages([
        noted(2, "detection_failed", "center_crop", "Detection didn't work."),
        noted(3, null, "stacked", PRESET),
        noted(4, "a_kind_from_later", "stacked", PRESET),
      ]),
    ).toEqual(["Clip 2: Detection didn't work.", `Clips 3 and 4: ${PRESET}`]);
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
