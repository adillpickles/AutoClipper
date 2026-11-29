import { describe, expect, it } from "vitest";

import {
  displayScores,
  gradeFromCount,
  gradeFromZ,
  gradesFor,
  gradeTone,
  scoreFromPosition,
  scoreTone,
} from "@/lib/score";

const candidate = (id: string, score: number) => ({
  candidate_id: id,
  score,
});

const display = (p: number) => Math.round(50 + 49 * Math.sqrt(p));

describe("displayScores", () => {
  it("scales a small result from its lowest score (50) to its best (99)", () => {
    const scores = displayScores([
      candidate("a", 3.4),
      candidate("b", 2.9),
      candidate("c", 1.0),
      candidate("d", -0.5),
      candidate("e", -2),
    ]);
    // Ten or fewer moments: the anchor is the lowest score, −2; the best is 3.4.
    expect([...scores.values()]).toEqual([
      99,
      display(4.9 / 5.4),
      display(3 / 5.4),
      display(1.5 / 5.4),
      50,
    ]);
  });

  it("gives the top of a one-moment result 99", () => {
    expect(displayScores([candidate("only", -4)]).get("only")).toBe(99);
  });

  it("gives tied scores the same value", () => {
    const scores = displayScores([
      candidate("a", 4),
      candidate("b", 4),
      candidate("c", 3),
      candidate("d", 3),
      candidate("e", 1),
      candidate("f", 0),
      candidate("g", -1),
      candidate("h", -2),
    ]);
    // Anchor −2 (the lowest), best 4.
    expect(scores.get("a")).toBe(99);
    expect(scores.get("b")).toBe(99);
    expect(scores.get("c")).toBe(display(5 / 6));
    expect(scores.get("d")).toBe(scores.get("c"));
    expect(scores.get("e")).toBe(display(3 / 6));
    expect(scores.get("h")).toBe(50);
  });

  it("gives 99 to everything at the anchor when the best is the anchor too", () => {
    const scores = displayScores([
      candidate("a", 1.5),
      candidate("b", 1.5),
      candidate("c", 1.5),
    ]);
    expect([...scores.values()]).toEqual([99, 99, 99]);

    const mostlyTied = displayScores([
      candidate("a", 2),
      candidate("b", 2),
      candidate("c", 2),
      candidate("d", -1),
    ]);
    expect([...mostlyTied.values()]).toEqual([99, 99, 99, 50]);
  });

  it("works with negative scores", () => {
    const scores = displayScores([
      candidate("a", -1),
      candidate("b", -2),
      candidate("c", -3),
      candidate("d", -4),
      candidate("e", -5),
    ]);
    // Anchor −5, best −1.
    expect([...scores.values()]).toEqual([
      99,
      display(0.75),
      display(0.5),
      display(0.25),
      50,
    ]);
  });

  it("lets an outlier stand apart without flattening the rest", () => {
    const scores = displayScores([
      candidate("outlier", 20),
      candidate("a", 3),
      candidate("b", 2),
      candidate("c", 1),
      candidate("d", 0),
    ]);
    expect(scores.get("outlier")).toBe(99);
    // Anchor 0, best 20: a is 3/20 of the way up, which still reads well above the floor.
    expect(scores.get("a")).toBe(display(3 / 20));
    expect(scores.get("a")).toBeGreaterThanOrEqual(60);
    expect(scores.get("d")).toBe(50);
  });

  it("keeps a clear winner from pushing the rest of a top 10 down to the floor", () => {
    // Shaped like a real result: one dominant moment, then a slow decline.
    const real = [12, 5.2, 4.6, 4.5, 4.1, 3.9, 3.9, 3.6, 3.5, 3.4];
    const rest = Array.from({ length: 40 }, (_, i) => 3.2 - i * 0.05);
    const scores = displayScores(
      [...real, ...rest].map((s, i) => candidate(`c${i}`, s)),
    );
    const top10 = real.map((_, i) => scores.get(`c${i}`) ?? 0);
    expect(top10[0]).toBe(99);
    expect(Math.min(...top10)).toBeGreaterThanOrEqual(60);
    expect(top10).toEqual([...top10].sort((a, b) => b - a));
  });

  it("anchors a big result at its median", () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      candidate(`c${i}`, 100 - i),
    );
    const scores = displayScores(many);
    // Median 75.5 is below the 11th-best (90), so it's the anchor; the best is 100.
    expect(scores.get("c0")).toBe(99);
    expect(scores.get("c9")).toBe(display(15.5 / 24.5));
    expect(scores.get("c24")).toBe(display(0.5 / 24.5));
    expect(scores.get("c25")).toBe(50);
    expect(scores.get("c49")).toBe(50);
  });

  it("keeps a mid-sized result's top 10 above the floor", () => {
    // 15 moments: the median (rank 8) would put ranks 8-10 at 50; the 11th-best anchors instead.
    const scores = displayScores(
      Array.from({ length: 15 }, (_, i) => candidate(`c${i}`, 15 - i)),
    );
    for (let i = 0; i < 10; i++)
      expect(scores.get(`c${i}`)).toBeGreaterThan(50);
    for (let i = 10; i < 15; i++) expect(scores.get(`c${i}`)).toBe(50);
  });

  it("is empty for a result without candidates", () => {
    expect(displayScores([]).size).toBe(0);
  });
});

describe("scoreFromPosition", () => {
  it.each([
    [0, 50],
    [0.5, 75],
    [1, 99],
    [-1, 50],
    [2, 99],
    [Number.NaN, 50],
  ])("%d → %d", (p, expected) => {
    expect(scoreFromPosition(p)).toBe(expected);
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

  it("says the chat replay was missing, from the result's warnings, for results without signal_strength", () => {
    const [chat, audio] = gradesFor(
      { top_signals: ["audio_rms_max_z"], n_viewer_clips: 0 },
      [{ code: "chat_missing" }],
    );
    expect(chat.grade).toBe("–");
    expect(chat.reason).toBe("No chat replay was available for this VOD");
    expect(audio.grade).toBe("A");

    const [, noAudio] = gradesFor(
      { top_signals: ["chat_msg_rate_z"], n_viewer_clips: 0 },
      [{ code: "audio_missing" }, { code: "viewer_clips_missing" }],
    );
    expect(noAudio.grade).toBe("–");
    expect(noAudio.reason).toBe("No audio was available for this VOD");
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
