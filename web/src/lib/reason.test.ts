import { describe, expect, it } from "vitest";

import {
  measuredReason,
  reasonFor,
  signalDetailsFor,
  titleFor,
} from "@/lib/reason";

describe("reasonFor", () => {
  it.each([
    [
      ["chat_msg_rate_z", "audio_rms_max_z"],
      3,
      "Chat exploded and the streamer got loud",
    ],
    [["audio_rms_max_z"], 0, "The streamer got loud"],
    [
      ["chat_msg_rate_z", "chat_msg_rate_lead1", "audio_rms_rz"],
      0,
      "Chat exploded and the streamer got loud",
    ],
    [["chat_unique_rate_z"], 0, "Lots of viewers reacted"],
    [["something_new"], 2, "Viewers clipped this moment"],
    [["something_new"], 0, "Chat and audio stood out here"],
    [
      ["audio_evt_scream", "chat_msg_rate_z"],
      0,
      "The streamer screamed and chat exploded",
    ],
    [["chat_keyword_rate"], 0, "Chat called for a clip"],
    [[], 1, "Viewers clipped this moment"],
    [[], 0, "Steady activity throughout"],
  ])("%j with %i clips reads %s", (signals, clips, reason) => {
    expect(reasonFor({ top_signals: signals, n_viewer_clips: clips })).toBe(
      reason,
    );
  });

  it("prefers server-supplied reason over top_signals fallback", () => {
    expect(
      reasonFor({
        top_signals: ["chat_msg_rate_z"],
        n_viewer_clips: 3,
        reason:
          "Chat jumped to 6× its usual rate with lots of laugh reactions; 3 viewer clips",
      }),
    ).toBe(
      "Chat jumped to 6× its usual rate with lots of laugh reactions; 3 viewer clips",
    );
  });

  it("falls back when server reason is null or whitespace", () => {
    expect(
      reasonFor({
        top_signals: ["audio_rms_max_z"],
        n_viewer_clips: 0,
        reason: "   ",
      }),
    ).toBe("The streamer got loud");
  });
});

describe("reasonFor with the AI helper (#385)", () => {
  const base = {
    top_signals: ["chat_msg_rate_z"],
    n_viewer_clips: 0,
    reason: "Chat exploded.",
  };

  it("shows the AI summary when there is one, keeping the measured reason", () => {
    const candidate = {
      ...base,
      ai_summary: "  The streamer wins a 1v3 clutch  ",
    };
    expect(reasonFor(candidate)).toBe("The streamer wins a 1v3 clutch");
    expect(measuredReason(candidate)).toBe("Chat exploded.");
  });

  it.each([undefined, null, "", "   "])(
    "falls back to the reason without a summary (%j)",
    (summary) => {
      expect(reasonFor({ ...base, ai_summary: summary })).toBe(
        "Chat exploded.",
      );
    },
  );
});

describe("titleFor", () => {
  it("prefers server-supplied title when present", () => {
    expect(
      titleFor({
        top_signals: ["chat_msg_rate_z"],
        n_viewer_clips: 0,
        title: "Loud audio & laughing chat",
      }),
    ).toBe("Loud audio & laughing chat");
  });

  it.each([
    [["chat_msg_rate_z", "audio_rms_max_z"], 0, "Loud audio & chat spike"],
    [["chat_msg_rate_z"], 0, "Chat surge"],
    [["audio_rms_max_z"], 0, "Loud audio spike"],
    [[], 3, "Popular viewer clip"],
    [[], 1, "Viewer-clipped moment"],
    [[], 0, "Stream moment"],
  ])("falls back for %j with %i clips to %s", (signals, clips, expected) => {
    expect(titleFor({ top_signals: signals, n_viewer_clips: clips })).toBe(
      expected,
    );
  });
});

describe("signalDetailsFor", () => {
  it("prefers server-supplied signal_details", () => {
    const serverDetails = [
      {
        kind: "chat_rate",
        label: "Chat rate",
        detail: "6× usual stream rate (z=3.4)",
      },
      {
        kind: "viewer_clips",
        label: "Viewer clips",
        detail: "3 viewer clips overlap this moment",
      },
    ];
    expect(
      signalDetailsFor({
        top_signals: ["chat_msg_rate_z"],
        n_viewer_clips: 3,
        signal_details: serverDetails,
      }),
    ).toEqual(serverDetails);
  });

  it("derives deduplicated fallback details from top_signals and viewer clips", () => {
    expect(
      signalDetailsFor({
        top_signals: [
          "chat_msg_rate_z",
          "chat_msg_rate_lead1",
          "audio_rms_max_z",
        ],
        n_viewer_clips: 2,
      }),
    ).toEqual([
      { kind: "chat_rate", label: "Chat rate", detail: "Chat exploded" },
      {
        kind: "audio_loudness",
        label: "Audio loudness",
        detail: "The streamer got loud",
      },
      {
        kind: "viewer_clips",
        label: "Viewer clips",
        detail: "2 viewer clips overlap this moment",
      },
    ]);
  });

  it("respects an explicit empty signal_details array from schema 1.1", () => {
    expect(
      signalDetailsFor({
        top_signals: ["audio_rms_max_z"],
        n_viewer_clips: 0,
        signal_details: [],
      }),
    ).toEqual([]);
  });

  it("returns empty array when neither signals nor viewer clips exist", () => {
    expect(signalDetailsFor({ top_signals: [], n_viewer_clips: 0 })).toEqual(
      [],
    );
  });
});

describe("reasonFor on results saved before the grades (#303)", () => {
  const old = (
    reason: string,
    chatZ: number | null,
    audioZ: number | null,
    clips: number,
    title = "Loud audio & laughing chat",
  ) => ({
    top_signals: ["chat_msg_rate_z"],
    n_viewer_clips: clips,
    title,
    reason,
    signal_strength: { chat_z: chatZ, audio_z: audioZ },
  });

  it("says a reason that repeats its details' numbers plainly instead", () => {
    const reason = reasonFor(
      old(
        "Chat jumped to 6\u00d7 its usual rate with lots of laugh reactions; loudest moment in the last 20 minutes; 3 viewer clips",
        3.4,
        2.6,
        3,
      ),
    );
    expect(reason).toBe(
      "Chat erupted in laughter while the audio got loud, and a few viewers clipped it",
    );
    expect(reason).not.toMatch(/\d/);
  });

  it("names only what the approximate grades rate A or B, and keeps what lowered the rank", () => {
    expect(
      reasonFor(
        old(
          "Chat jumped to 1.9\u00d7 its usual rate with shocked reactions; loud audio spike; 1 viewer clip; ranked lower: near the start of the stream",
          1.6,
          1.2,
          1,
          "Loud audio & shocked chat",
        ),
      ),
    ).toBe(
      "Chat and audio picked up a little; ranked lower: near the start of the stream",
    );
    expect(
      reasonFor(
        old("Loudest moment of the stream; 25 viewer clips", -0.3, 5.4, 25),
      ),
    ).toBe("The stream hit its loudest point, and lots of viewers clipped it");
    expect(
      reasonFor(old("Steady activity throughout; 2 viewer clips", 0.2, 0.1, 0)),
    ).toBe("Nothing stood out much here");
  });

  it("keeps the server's sentence when it has the grades, no numbers, or no readings", () => {
    const plain = "Chat laughed while the audio got loud";
    expect(
      reasonFor({
        ...old(plain, 2.4, 2.1, 0),
        grades: {
          chat: { grade: "B", note: "Chat was clearly busier than usual" },
          audio: {
            grade: "B",
            note: "Clearly louder than usual for this stream",
          },
          viewer_clips: {
            grade: "D",
            note: "Viewers clipped other moments of this stream, but not this one",
          },
        },
      }),
    ).toBe(plain);
    expect(reasonFor(old("Loudest moment of the stream", 1.2, 0.4, 0))).toBe(
      "Loudest moment of the stream",
    );
    expect(
      reasonFor({
        top_signals: [],
        n_viewer_clips: 3,
        reason: "Chat jumped to 6\u00d7 its usual rate; 3 viewer clips",
      }),
    ).toBe("Chat jumped to 6\u00d7 its usual rate; 3 viewer clips");
  });
});

describe("reasonFor's chat mood on older results (#303 review)", () => {
  const old = (reason: string, title: string, chatZ = 2.4) => ({
    top_signals: ["chat_msg_rate_z"],
    n_viewer_clips: 0,
    title,
    reason,
    signal_strength: { chat_z: chatZ, audio_z: 0.3 },
  });

  it("doesn't turn the streamer's laughter into chat laughter", () => {
    expect(
      reasonFor(
        old(
          "Chat jumped to 4\u00d7 its usual rate; laughter detected in audio",
          "Big laugh & chat spike",
        ),
      ),
    ).toBe("Chat spiked");
    expect(
      reasonFor(
        old(
          "Chat jumped to 4× its usual rate; scream or shout detected",
          "Loud scream & chat spike",
        ),
      ),
    ).toBe("Chat spiked");
  });

  it.each([
    [
      "Chat jumped to 4\u00d7 its usual rate with lots of laugh reactions",
      "Chat surge",
      "Chat laughed",
    ],
    [
      "Chat jumped to 4\u00d7 its usual rate with lots of hype reactions",
      "Chat surge",
      "Chat got hyped",
    ],
    [
      "Chat jumped to 4\u00d7 its usual rate with shocked reactions",
      "Chat surge",
      "Chat reacted in shock",
    ],
    [
      "Chat jumped to 4\u00d7 its usual rate",
      "Loud audio & laughing chat",
      "Chat laughed",
    ],
    [
      "Chat jumped to 4\u00d7 its usual rate",
      "Hype chat surge",
      "Chat got hyped",
    ],
  ])(
    "takes the mood from chat's own words: %s / %s",
    (reason, title, expected) => {
      expect(reasonFor(old(reason, title))).toBe(expected);
    },
  );

  it("grades viewer clips against the VOD when given the result's context", () => {
    const candidate = {
      ...old(
        "Chat jumped to 4\u00d7 its usual rate; 5 viewer clips",
        "Chat surge",
      ),
      n_viewer_clips: 5,
      start_s: 100,
      end_s: 130,
    };
    expect(reasonFor(candidate)).toBe(
      "Chat spiked, and lots of viewers clipped it",
    );
    // 400 clips over 4 hours: 5 clips on 30 s is a B ("a few").
    expect(
      reasonFor(candidate, { n_viewer_clips_total: 400, duration_s: 14_400 }),
    ).toBe("Chat spiked, and a few viewers clipped it");
  });
});
