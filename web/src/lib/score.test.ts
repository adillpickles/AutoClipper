import { describe, expect, it } from "vitest";

import {
  displayScores,
  gradeFromCount,
  gradeFromZ,
  gradesFor,
  gradeTone,
  scoreFromPercentile,
  scoreTone,
} from "@/lib/score";

const candidate = (id: string, score: number) => ({
  candidate_id: id,
  score,
});

describe("displayScores", () => {
  it("maps the percentile among all candidates onto 50–99", () => {
    const scores = displayScores([
      candidate("a", 3.4),
      candidate("b", 2.9),
      candidate("c", 1.0),
      candidate("d", -0.5),
      candidate("e", -2),
    ]);
    // Percentiles 1, 0.75, 0.5, 0.25, 0 → 50 + 49 p, rounded.
    expect([...scores.values()]).toEqual([99, 87, 75, 62, 50]);
  });

  it("gives the top of a one-moment result 99", () => {
    expect(displayScores([candidate("only", -4)]).get("only")).toBe(99);
  });

  it("gives tied scores the same, higher value", () => {
    const scores = displayScores([
      candidate("a", 2),
      candidate("b", 2),
      candidate("c", 1),
    ]);
    expect(scores.get("a")).toBe(99);
    expect(scores.get("b")).toBe(99);
    expect(scores.get("c")).toBe(50);
  });

  it("ranks within the whole result, not just the top 10", () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      candidate(`c${i}`, 100 - i),
    );
    const scores = displayScores(many);
    expect(scores.get("c0")).toBe(99);
    expect(scores.get("c9")).toBe(Math.round(50 + 49 * (40 / 49)));
    expect(scores.get("c49")).toBe(50);
  });

  it("is empty for a result without candidates", () => {
    expect(displayScores([]).size).toBe(0);
  });
});

describe("scoreFromPercentile", () => {
  it.each([
    [0, 50],
    [0.5, 75],
    [1, 99],
    [-1, 50],
    [2, 99],
    [Number.NaN, 50],
  ])("%d → %d", (p, expected) => {
    expect(scoreFromPercentile(p)).toBe(expected);
  });
});

describe("scoreTone", () => {
  it.each([
    [99, "high"],
    [80, "high"],
    [79, "mid"],
    [60, "mid"],
    [59, "low"],
    [50, "low"],
  ] as const)("%d is %s", (score, tone) => {
    expect(scoreTone(score)).toBe(tone);
  });
});

describe("gradeFromZ", () => {
  it.each([
    [4.1, "A"],
    [3, "A"],
    [2.9, "A-"],
    [2.5, "A-"],
    [2.4, "B"],
    [2, "B"],
    [1.9, "C"],
    [1, "C"],
    [0.99, "D"],
    [-1.2, "D"],
    [null, "–"],
    [undefined, "–"],
  ] as const)("z %s → %s", (z, grade) => {
    expect(gradeFromZ(z)).toBe(grade);
  });
});

describe("gradeFromCount", () => {
  it.each([
    [0, "–"],
    [1, "C"],
    [2, "B"],
    [3, "A"],
    [12, "A"],
  ] as const)("%d clips → %s", (count, grade) => {
    expect(gradeFromCount(count)).toBe(grade);
  });
});

describe("gradeTone", () => {
  it("colors A lime, B yellow, C and D orange and – quiet", () => {
    expect(gradeTone("A")).toBe("high");
    expect(gradeTone("A-")).toBe("high");
    expect(gradeTone("B")).toBe("mid");
    expect(gradeTone("C")).toBe("low");
    expect(gradeTone("D")).toBe("low");
    expect(gradeTone("–")).toBe("none");
  });
});

describe("gradesFor", () => {
  it("grades chat and audio from signal_strength, with the matching detail as the reason", () => {
    const grades = gradesFor({
      top_signals: ["chat_msg_rate_z", "audio_rms_max_z"],
      n_viewer_clips: 3,
      signal_details: [
        {
          kind: "chat_laugh",
          label: "Chat reaction",
          detail: "High laugh-reaction activity",
        },
        {
          kind: "chat_rate",
          label: "Chat rate",
          detail: "6× usual stream rate (z=3.4)",
        },
        {
          kind: "audio_loudness",
          label: "Audio loudness",
          detail: "Loudest moment of the stream (z=2.6)",
        },
        {
          kind: "viewer_clips",
          label: "Viewer clips",
          detail: "3 viewer clips overlap this moment",
        },
      ],
      signal_strength: { chat_z: 3.4, audio_z: 2.6 },
    });
    expect(grades).toEqual([
      {
        family: "chat",
        label: "Chat",
        grade: "A",
        reason: "Chat rate: 6× usual stream rate (z=3.4)",
      },
      {
        family: "audio",
        label: "Audio",
        grade: "A-",
        reason: "Audio loudness: Loudest moment of the stream (z=2.6)",
      },
      {
        family: "viewer_clips",
        label: "Viewer clips",
        grade: "A",
        reason: "Viewer clips: 3 viewer clips overlap this moment",
      },
    ]);
  });

  it("says a family is missing when its z is null", () => {
    const [chat, audio, clips] = gradesFor({
      top_signals: ["audio_rms_max_z"],
      n_viewer_clips: 0,
      signal_details: [],
      signal_strength: { chat_z: null, audio_z: 1.4 },
    });
    expect(chat.grade).toBe("–");
    expect(chat.reason).toBe("No chat replay was available for this VOD");
    expect(audio.grade).toBe("C");
    expect(audio.reason).toBe("A little louder than usual");
    expect(clips.grade).toBe("–");
    expect(clips.reason).toBe("Nobody clipped this moment");
  });

  it("falls back to the explanation for results without signal_strength", () => {
    const [chat, audio, clips] = gradesFor({
      top_signals: ["chat_msg_rate_z", "chat_laugh_rate", "audio_rms_max_z"],
      n_viewer_clips: 2,
    });
    // Chat leads the top two; audio is listed further down; two viewer clips.
    expect(chat.grade).toBe("A");
    expect(audio.grade).toBe("B");
    expect(clips.grade).toBe("B");
    expect(clips.reason).toBe("2 viewer clips overlap this moment");
  });

  it("uses signal_details for the fallback when top_signals is empty", () => {
    const [chat, audio] = gradesFor({
      top_signals: [],
      n_viewer_clips: 1,
      signal_details: [
        { kind: "viewer_clips", label: "Viewer clips", detail: "1 clip" },
        { kind: "pause_snap", label: "Speech boundaries", detail: "Snapped" },
        { kind: "audio_onset", label: "Audio activity", detail: "Busy" },
      ],
    });
    expect(chat.grade).toBe("–");
    expect(chat.reason).toBe("Chat didn't stand out here");
    expect(audio.grade).toBe("B");
    expect(audio.reason).toBe("Audio activity: Busy");
  });

  it("treats a null signal_strength like a missing one", () => {
    const [chat] = gradesFor({
      top_signals: ["chat_msg_rate_z"],
      n_viewer_clips: 0,
      signal_strength: null,
    });
    expect(chat.grade).toBe("A");
  });
});
