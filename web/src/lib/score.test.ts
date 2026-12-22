import { describe, expect, it } from "vitest";

import type {
  AnalysisWarning,
  Candidate,
  CandidateGrades,
} from "@/lib/api/types";
import {
  clipContextOf,
  clipPoints,
  displayScores,
  estimatedGrades,
  GRADE_WEIGHTS,
  gradeForPoints,
  gradeFromCount,
  gradedZ,
  gradeFromZ,
  gradesFor,
  gradeTone,
  scoreMeaning,
  scoreTone,
  zPoints,
} from "@/lib/score";

type Partial303 = Pick<Candidate, "candidate_id"> &
  Partial<
    Pick<
      Candidate,
      | "score"
      | "n_viewer_clips"
      | "signal_strength"
      | "display_score"
      | "grades"
    >
  >;

const SERVER_GRADES: CandidateGrades = {
  chat: { grade: "B", note: "Chat was clearly busier than usual" },
  audio: {
    grade: null,
    note: "Twitch muted the audio here, so the score leaves it out",
  },
  viewer_clips: { grade: "A", note: "Lots of viewers clipped this moment" },
};

/** A candidate graded by the server (#303). */
const graded = (
  id: string,
  displayScore: number,
  extra: Partial<Partial303> = {},
): Partial303 => ({
  candidate_id: id,
  score: 1,
  n_viewer_clips: 3,
  signal_strength: { chat_z: 2.4, audio_z: null },
  display_score: displayScore,
  grades: SERVER_GRADES,
  ...extra,
});

/** A candidate from a result saved before #303, with `signal_strength` (#259). */
const older = (
  id: string,
  chatZ: number | null,
  audioZ: number | null,
  clips = 0,
): Partial303 => ({
  candidate_id: id,
  score: 1,
  n_viewer_clips: clips,
  signal_strength: { chat_z: chatZ, audio_z: audioZ },
});

/** The documented score: the weighted mean of the available families' points, half up. */
const expected = (chat: number | null, audio: number | null, clips: number) => {
  const parts: [number, number][] = [];
  if (chat !== null) parts.push([GRADE_WEIGHTS.chat, zPoints(chat)]);
  if (audio !== null) parts.push([GRADE_WEIGHTS.audio, zPoints(audio)]);
  parts.push([GRADE_WEIGHTS.viewer_clips, clipPoints(clips)]);
  const total = parts.reduce((sum, [weight]) => sum + weight, 0);
  const mean = parts.reduce((sum, [weight, p]) => sum + weight * p, 0) / total;
  return Math.floor(mean + 0.5);
};

describe("the scale", () => {
  it.each([
    [-1, 0, "D"],
    [0, 0, "D"],
    [0.5, 20, "D"],
    [0.94, 36, "D"], // graded at one decimal, as the server does: 0.9
    [0.96, 40, "C"], // rounds to 1.0
    [1, 40, "C"],
    [1.9, 58, "C"],
    [2, 60, "B"],
    [2.9, 78, "B"],
    [3, 80, "A"],
    [4.5, 90, "A"],
    [6, 100, "A"],
    [12, 100, "A"],
  ])("z %s is %s points, %s", (z, points, grade) => {
    expect(zPoints(z)).toBeCloseTo(points, 6);
    expect(gradeFromZ(z)).toBe(grade);
  });

  it.each([
    [0, 25, "D"],
    [1, 50, "C"],
    [2, 60, "B"],
    [4, 73.33, "B"],
    [5, 80, "A"],
    [10, 100, "A"],
    [40, 100, "A"],
  ])("%s viewer clips is %s points, %s", (count, points, grade) => {
    expect(clipPoints(count)).toBeCloseTo(points, 2);
    expect(gradeFromCount(count)).toBe(grade);
  });

  it("puts the letters at the bands' floors", () => {
    expect(gradeForPoints(80)).toBe("A");
    expect(gradeForPoints(79.99)).toBe("B");
    expect(gradeForPoints(60)).toBe("B");
    expect(gradeForPoints(59.99)).toBe("C");
    expect(gradeForPoints(40)).toBe("C");
    expect(gradeForPoints(39.99)).toBe("D");
    expect(gradeFromZ(null)).toBe("–");
    expect(gradeFromZ(undefined)).toBe("–");
  });
});

describe("displayScores", () => {
  it("uses the server's display_score as it is", () => {
    const scores = displayScores([graded("a", 64), graded("b", 91)]);
    expect([...scores.entries()]).toEqual([
      ["a", 64],
      ["b", 91],
    ]);
  });

  it("doesn't depend on the other moments of the result", () => {
    const alone = displayScores([older("x", 2.4, 1.1, 1)]).get("x");
    const crowd = displayScores([
      graded("best", 98),
      older("x", 2.4, 1.1, 1),
      older("worst", -1, -1, 0),
    ]).get("x");
    expect(alone).toBe(crowd);
    expect(alone).toBe(expected(2.4, 1.1, 1));
  });

  it("scores a mixed result: server fields where present, the approximation elsewhere", () => {
    const scores = displayScores([
      graded("new", 72),
      older("old", 3.4, 2.6, 3),
      { candidate_id: "ancient", score: 4, n_viewer_clips: 2 },
    ]);
    expect(scores.get("new")).toBe(72);
    expect(scores.get("old")).toBe(expected(3.4, 2.6, 3));
    // Saved before signal_strength: chat and audio are unknown, so no honest score.
    expect(scores.has("ancient")).toBe(false);
  });

  it("leaves an unavailable family out of an older result's score, never as 0", () => {
    const scores = displayScores([older("a", null, 3.0, 0)]);
    expect(scores.get("a")).toBe(expected(null, 3.0, 0));
    // The clip list couldn't be fetched: viewer clips are left out too.
    const fetched = displayScores(
      [older("b", 3.0, null, 0)],
      [{ code: "viewer_clips_missing" }],
    );
    expect(fetched.get("b")).toBe(80);
  });

  it("gives no score to a moment the server graded but couldn't score", () => {
    const scores = displayScores([
      graded("nothing", 0, { display_score: undefined }),
    ]);
    expect(scores.has("nothing")).toBe(false);
  });

  it("never scores weak chat and few clips in the 90s", () => {
    const score = displayScores([older("a", 1.5, 9, 1)]).get("a");
    expect(score).toBeDefined();
    expect(score!).toBeLessThan(80);
  });
});

describe("scoreMeaning", () => {
  it("names the model's rating as such, beside the letters, when the result says it is one", () => {
    const meaning = scoreMeaning({ display_score_is_model_rating: true });
    expect(meaning.label).toBe("Model rating");
    expect(meaning.caption).toContain("overall rating");
    expect(meaning.caption).toContain("letters describe the signals");
  });

  it("keeps the plain score whenever the result doesn't say the number is a model rating", () => {
    for (const result of [
      { display_score_is_model_rating: false },
      { display_score_is_model_rating: null },
      {},
      undefined,
    ]) {
      expect(scoreMeaning(result)).toEqual({ label: "Score", caption: null });
    }
  });
});

describe("scoreTone", () => {
  it("follows the grade bands", () => {
    expect(scoreTone(100)).toBe("high");
    expect(scoreTone(80)).toBe("high");
    expect(scoreTone(79)).toBe("mid");
    // Three Bs: a good clip, not a poor one.
    expect(scoreTone(64)).toBe("mid");
    expect(scoreTone(60)).toBe("mid");
    expect(scoreTone(59)).toBe("low");
    expect(scoreTone(12)).toBe("low");
    for (const score of [0, 39, 40, 59, 60, 79, 80, 100]) {
      expect(scoreTone(score)).toBe(gradeTone(gradeForPoints(score)));
    }
  });
});

describe("gradeTone", () => {
  it("maps letters to tones", () => {
    expect(gradeTone("A")).toBe("high");
    expect(gradeTone("B")).toBe("mid");
    expect(gradeTone("C")).toBe("low");
    expect(gradeTone("D")).toBe("low");
    expect(gradeTone("–")).toBe("none");
  });
});

describe("gradesFor", () => {
  it("returns the server's grades and notes, an unavailable one as –", () => {
    expect(gradesFor(graded("a", 70))).toEqual([
      {
        family: "chat",
        label: "Chat",
        grade: "B",
        reason: "Chat was clearly busier than usual",
      },
      {
        family: "audio",
        label: "Audio",
        grade: "–",
        reason: "Twitch muted the audio here, so the score leaves it out",
      },
      {
        family: "viewer_clips",
        label: "Viewer clips",
        grade: "A",
        reason: "Lots of viewers clipped this moment",
      },
    ]);
  });

  it("shows Most replayed and Audio for a YouTube video", () => {
    const youtube: CandidateGrades = {
      chat: { grade: null, note: "YouTube videos have no chat replay" },
      audio: { grade: "C", note: "A little louder than usual" },
      viewer_clips: {
        grade: null,
        note: "YouTube videos have no viewer clips",
      },
      most_replayed: {
        grade: "A",
        note: "One of the most replayed parts of the video",
      },
    };
    const candidate = graded("a", 80, { grades: youtube });
    expect(gradesFor(candidate).map((g) => [g.label, g.grade])).toEqual([
      ["Most replayed", "A"],
      ["Audio", "C"],
    ]);
    // Without the curve (ranked by loudness), only Audio: no empty Chat or Viewer clips.
    const loudOnly: CandidateGrades = { ...youtube, most_replayed: null };
    const context = clipContextOf({
      warnings: [],
      n_viewer_clips_total: 0,
      vod: { duration_s: 600, video_id: "yt-AbCdEfGhIjK" },
    });
    expect(
      gradesFor(graded("b", 40, { grades: loudOnly }), context).map(
        (g) => g.label,
      ),
    ).toEqual(["Audio"]);
  });

  it("shows a YouTube video's Chat grade when a chat replay was graded", () => {
    const withChat: CandidateGrades = {
      chat: { grade: "B", note: "Chat was clearly busier than usual" },
      audio: { grade: "C", note: "A little louder than usual" },
      viewer_clips: {
        grade: null,
        note: "YouTube videos have no viewer clips",
      },
      most_replayed: {
        grade: "A",
        note: "One of the most replayed parts of the video",
      },
    };
    const context = clipContextOf({
      warnings: [],
      n_viewer_clips_total: 0,
      vod: { duration_s: 600, video_id: "yt-AbCdEfGhIjK" },
    });
    expect(
      gradesFor(graded("a", 80, { grades: withChat }), context).map((g) => [
        g.label,
        g.grade,
      ]),
    ).toEqual([
      ["Most replayed", "A"],
      ["Chat", "B"],
      ["Audio", "C"],
    ]);
    const noCurve: CandidateGrades = { ...withChat, most_replayed: null };
    expect(
      gradesFor(graded("b", 60, { grades: noCurve }), context).map((g) => [
        g.label,
        g.grade,
      ]),
    ).toEqual([
      ["Chat", "B"],
      ["Audio", "C"],
    ]);
  });

  it("prefers the server's grades over the result's warnings", () => {
    const grades = gradesFor(graded("a", 70), [{ code: "chat_missing" }]);
    expect(grades[0].grade).toBe("B");
  });

  it("grades an older result on the documented thresholds, in plain words", () => {
    const grades = gradesFor(older("a", 3.4, 2.6, 3));
    expect(grades.map((g) => [g.label, g.grade, g.reason])).toEqual([
      ["Chat", "A", "Chat was far busier than usual"],
      ["Audio", "B", "Clearly louder than usual for this stream"],
      ["Viewer clips", "B", "A few viewers clipped this moment"],
    ]);
    // No raw statistic in a note: those stay in the details.
    for (const grade of grades) expect(grade.reason).not.toMatch(/\d|z=/);
  });

  it.each([
    [1.4, 1.2, 1, "C", "Chat was a little busier than usual", "C"],
    [0.4, 0.2, 0, "D", "Chat stayed near its usual pace", "D"],
    [-0.6, -0.8, 6, "D", "Chat was quieter than usual", "A"],
  ])(
    "older result chat %s, audio %s, %s clips",
    (chatZ, audioZ, clips, chatGrade, chatNote, clipGrade) => {
      const [chat, audio, viewerClips] = gradesFor(
        older("a", chatZ, audioZ, clips),
      );
      expect(chat.grade).toBe(chatGrade);
      expect(chat.reason).toBe(chatNote);
      expect(audio.reason).toBe(
        audioZ < 0
          ? "Quieter than usual for this stream"
          : audioZ >= 1
            ? "A little louder than usual"
            : "About as loud as usual",
      );
      expect(viewerClips.grade).toBe(clipGrade);
    },
  );

  it("says why an older result's family isn't graded", () => {
    const missing = gradesFor(older("a", null, null, 0), [
      { code: "chat_missing" },
      { code: "audio_missing" },
      { code: "viewer_clips_missing" },
    ]);
    expect(missing.map((g) => [g.grade, g.reason])).toEqual([
      [
        "–",
        "No chat replay was available for this VOD, so the score leaves chat out",
      ],
      [
        "–",
        "No audio was available for this VOD, so the score leaves audio out",
      ],
      [
        "–",
        "Twitch's viewer clips couldn't be fetched for this VOD, so the score leaves them out",
      ],
    ]);
    // A chat download that failed isn't a VOD without a replay (the warning's optional
    // `reason`; older servers and results have none).
    const chatWith = (reason: unknown) =>
      gradesFor(older("a", null, null, 0), [
        { code: "chat_missing", message: "…", reason } as AnalysisWarning,
      ])[0].reason;
    expect(chatWith("download_failed")).toBe(
      "The chat replay couldn't be downloaded, so the score leaves chat out",
    );
    expect(chatWith("no_replay")).toBe(
      "No chat replay was available for this VOD, so the score leaves chat out",
    );
    expect(chatWith(null)).toBe(
      "No chat replay was available for this VOD, so the score leaves chat out",
    );
    const unmeasured = gradesFor(older("a", 2.0, null, 0));
    expect(unmeasured[1]).toMatchObject({
      grade: "–",
      reason:
        "There's no usable audio here (muted or missing), so the score leaves it out",
    });
    expect(unmeasured[2]).toMatchObject({
      grade: "D",
      reason: "Nobody clipped this moment",
    });
  });

  it("grades a result saved before signal_strength on its viewer clips only", () => {
    const grades = gradesFor({ n_viewer_clips: 2 });
    expect(grades.map((g) => [g.grade, g.reason])).toEqual([
      [
        "–",
        "This result was saved before chat was graded; analyse it again to grade it",
      ],
      [
        "–",
        "This result was saved before audio was graded; analyse it again to grade it",
      ],
      ["B", "A few viewers clipped this moment"],
    ]);
  });

  it("matches the score: the letters are the bands of the same points", () => {
    const candidate = older("a", 2.2, 0.5, 5);
    const estimate = estimatedGrades(candidate);
    expect(estimate.chat.points).toBeCloseTo(zPoints(2.2));
    expect(gradesFor(candidate).map((g) => g.grade)).toEqual(["B", "D", "A"]);
    expect(displayScores([candidate]).get("a")).toBe(expected(2.2, 0.5, 5));
  });
});

describe("review fixes (#303)", () => {
  const longOld = (
    clips: number,
    chatZ: number | null = 3,
    audioZ: number | null = 3,
  ): Partial303 & { start_s: number; end_s: number } => ({
    ...older("m", chatZ, audioZ, clips),
    start_s: 100,
    end_s: 130,
  });

  it("clamps the server's display_score to 0–100", () => {
    const scores = displayScores([graded("hi", 150), graded("lo", -5)]);
    expect(scores.get("hi")).toBe(100);
    expect(scores.get("lo")).toBe(0);
  });

  it("leaves viewer clips out on a VOD nobody has clipped, as the pipeline does", () => {
    const context = { n_viewer_clips_total: 0, duration_s: 14_400 };
    const [, , clips] = gradesFor(longOld(0), context);
    expect(clips).toMatchObject({
      grade: "–",
      reason:
        "Nobody has clipped this VOD yet, so the score leaves viewer clips out",
    });
    // Chat z = 3 and audio z = 3 with clips left out: 80, not 66.
    expect(
      displayScores([{ ...longOld(0), candidate_id: "m" }], context).get("m"),
    ).toBe(80);
  });

  it("treats a clip total of null like a clip list that couldn't be fetched", () => {
    const context = { n_viewer_clips_total: null, duration_s: 14_400 };
    expect(gradesFor(longOld(0), context)[2]).toMatchObject({
      grade: "–",
      reason:
        "Twitch's viewer clips couldn't be fetched for this VOD, so the score leaves them out",
    });
  });

  it("measures clips against the VOD's clip rate on a heavily clipped VOD", () => {
    // 400 clips over 4 hours: a 30 s moment gets 0.83 on average, so 5 clips is a 6× lift (B).
    const context = { n_viewer_clips_total: 400, duration_s: 14_400 };
    const [, , clips] = gradesFor(longOld(5), context);
    expect(clips.grade).toBe("B");
    expect(clips.reason).toBe(
      "Clipped more than a typical moment of this stream, which gets clipped a lot",
    );
    // Without the context the count alone decides: A.
    expect(gradesFor(longOld(5))[2].grade).toBe("A");
    // A rarely clipped VOD keeps the counts.
    const rare = { n_viewer_clips_total: 4, duration_s: 14_400 };
    expect(gradesFor(longOld(1), rare)[2]).toMatchObject({
      grade: "C",
      reason: "One viewer clipped this moment",
    });
    expect(gradesFor(longOld(0), rare)[2]).toMatchObject({
      grade: "D",
      reason: "Viewers clipped other moments of this stream, but not this one",
    });
  });

  it("scores and grades an older result with the same context", () => {
    // Chat z = 3, audio z = 2, no clips, and the clip list couldn't be fetched: A, B, –.
    const candidate = { ...longOld(0, 3, 2), candidate_id: "m" };
    const context = {
      warnings: [{ code: "viewer_clips_missing" }],
      n_viewer_clips_total: null,
      duration_s: 3600,
    };
    expect(gradesFor(candidate, context).map((g) => g.grade)).toEqual([
      "A",
      "B",
      "–",
    ]);
    // (0.45 × 80 + 0.30 × 60) / 0.75 = 72, the score the grades imply.
    expect(displayScores([candidate], context).get("m")).toBe(72);
  });

  it.each([
    [2.95, 2.9, "B"], // stored halfway: rounded down, never more generous than the server
    [2.96, 3.0, "A"],
    [2.94, 2.9, "B"],
    [1.95, 1.9, "C"],
    [-0.05, -0.1, "D"],
    [-0.04, 0, "D"],
  ])("grades stored z %s as %s (%s)", (stored, graded, letter) => {
    expect(gradedZ(stored)).toBeCloseTo(graded, 9);
    expect(gradeFromZ(stored)).toBe(letter);
  });

  it("says quieter for a stored −0.05, as the server does", () => {
    const [, audio] = gradesFor(older("a", 1, -0.05, 0));
    expect(audio.reason).toBe("Quieter than usual for this stream");
    const [, steady] = gradesFor(older("a", 1, -0.04, 0));
    expect(steady.reason).toBe("About as loud as usual");
  });
});
