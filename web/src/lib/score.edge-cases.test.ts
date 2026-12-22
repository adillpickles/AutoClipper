import { describe, expect, it } from "vitest";

import type {
  AnalysisResult,
  Candidate,
  CandidateGrades,
} from "@/lib/api/types";
import {
  clipContextOf,
  clipPoints,
  displayScores,
  estimatedGrades,
  gradeForPoints,
  gradeFromCount,
  gradeFromZ,
  gradedZ,
  gradesFor,
  gradeTone,
  liftPoints,
  scoreMeaning,
  scoreTone,
  zPoints,
  type ClipContext,
} from "./score";

const SERVER_GRADES: CandidateGrades = {
  chat: { grade: "B", note: "Busy chat" },
  audio: { grade: "A", note: "Loud" },
  viewer_clips: { grade: null, note: "No clips" },
};

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: "c001",
    rank: 1,
    score: 1,
    start_s: 10,
    end_s: 40,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: [],
    ...overrides,
  };
}

describe("score scale under hostile numbers", () => {
  it("never awards maximum points to NaN readings", () => {
    expect(zPoints(Number.NaN)).toBe(0);
    expect(clipPoints(Number.NaN)).toBe(25);
    expect(liftPoints(Number.NaN)).toBe(20);
    expect(gradeForPoints(Number.NaN)).toBe("D");
    expect(gradeFromZ(Number.NaN)).toBe("–");
    expect(gradeFromZ(Infinity)).toBe("–");
    expect(gradeFromZ(-Infinity)).toBe("–");
    expect(gradeFromCount(Number.NaN)).toBe("–");
    expect(gradeFromCount(Infinity)).toBe("–");
  });

  it("clamps extreme readings and rounds z-scores down at halfway points", () => {
    expect(zPoints(Infinity)).toBe(100);
    expect(zPoints(-Infinity)).toBe(0);
    expect(clipPoints(-5)).toBe(25);
    expect(clipPoints(100)).toBe(100);
    expect(liftPoints(-1)).toBe(20);
    expect(liftPoints(100)).toBe(100);
    expect(gradedZ(2.95)).toBe(2.9);
    expect(gradedZ(-0.05)).toBe(-0.1);
    expect(gradedZ(2.96)).toBe(3);
    expect(gradedZ(-0.04)).toBeCloseTo(0, 9);
  });

  it("maps tones with a default branch for unknown grades", () => {
    expect(gradeTone("A")).toBe("high");
    expect(gradeTone("B")).toBe("mid");
    expect(gradeTone("C")).toBe("low");
    expect(gradeTone("D")).toBe("low");
    expect(gradeTone("–")).toBe("none");
    expect(gradeTone("E" as never)).toBe("none");
    expect(scoreTone(80)).toBe("high");
    expect(scoreTone(79.9)).toBe("mid");
    expect(scoreTone(60)).toBe("mid");
    expect(scoreTone(59.9)).toBe("low");
    expect(scoreTone(Number.NaN)).toBe("low");
  });
});

describe("scores and grades from responses", () => {
  it("clamps display scores and ignores non-finite ones", () => {
    const scores = displayScores([
      candidate({ candidate_id: "a", display_score: 150 }),
      candidate({ candidate_id: "b", display_score: -5 }),
      candidate({
        candidate_id: "c",
        display_score: Number.NaN,
        grades: SERVER_GRADES,
      }),
      candidate({
        candidate_id: "d",
        display_score: Infinity,
        signal_strength: { chat_z: 2, audio_z: 2 },
      }),
      candidate({ candidate_id: "e", grades: SERVER_GRADES }),
      candidate({ candidate_id: "f", signal_strength: null }),
    ]);
    expect(scores.get("a")).toBe(100);
    expect(scores.get("b")).toBe(0);
    expect(scores.has("c")).toBe(false);
    // A non-finite display_score with an old signal_strength falls back to the estimate.
    expect(scores.get("d")).not.toBeUndefined();
    expect(scores.has("e")).toBe(false);
    expect(scores.has("f")).toBe(false);
  });

  it("keeps duplicate candidate ids as the last score", () => {
    const scores = displayScores([
      candidate({ candidate_id: "a", display_score: 10 }),
      candidate({ candidate_id: "a", display_score: 90 }),
    ]);
    expect(scores.get("a")).toBe(90);
    expect(scores.size).toBe(1);
  });

  it("handles unknown grade letters and missing server families", () => {
    const grades = gradesFor(
      candidate({
        grades: {
          chat: { grade: "E" as never, note: "  " },
          audio: { grade: "A", note: "  Loud  " },
          viewer_clips: null as never,
        },
      }),
    );
    expect(grades.map((g) => [g.family, g.grade, g.reason])).toEqual([
      ["chat", "–", "Chat wasn't graded here"],
      ["audio", "A", "Loud"],
      ["viewer_clips", "–", "Viewer clips wasn't graded here"],
    ]);
  });

  it("shows Most replayed, Chat when it was graded, and Audio for YouTube results", () => {
    const youtube = gradesFor(
      candidate({
        grades: {
          ...SERVER_GRADES,
          most_replayed: { grade: "A", note: "Replayed a lot" },
        },
      }),
      { youtube: true },
    );
    expect(youtube.map((g) => [g.family, g.grade, g.reason])).toEqual([
      ["most_replayed", "A", "Replayed a lot"],
      ["chat", "B", "Busy chat"],
      ["audio", "A", "Loud"],
    ]);
    const noChat = { ...SERVER_GRADES, chat: { grade: null, note: "No chat" } };
    const noCurve = gradesFor(candidate({ grades: noChat }), {
      youtube: true,
    });
    expect(noCurve.map((g) => g.family)).toEqual(["audio"]);
  });

  it("builds clip context from sparse results and names the score", () => {
    expect(
      clipContextOf({
        warnings: [],
        n_viewer_clips_total: null,
        vod: { duration_s: 100, video_id: "yt-AbCdEfGhIjK" },
      }),
    ).toEqual({
      warnings: [],
      n_viewer_clips_total: null,
      duration_s: 100,
      youtube: true,
    });
    expect(
      clipContextOf({
        warnings: [],
        n_viewer_clips_total: 0,
        vod: { duration_s: 100 },
      }).youtube,
    ).toBe(false);
    expect(scoreMeaning(null)).toEqual({ label: "Score", caption: null });
    expect(
      scoreMeaning({ display_score_is_model_rating: true } as Pick<
        AnalysisResult,
        "display_score_is_model_rating"
      >).label,
    ).toBe("Model rating");
  });
});

describe("estimated grades for old results", () => {
  it("handles missing totals, missing signals and fractional clip counts", () => {
    const estimate = estimatedGrades(
      {
        n_viewer_clips: 0,
        signal_strength: { chat_z: Number.NaN, audio_z: 2 },
        start_s: 10,
        end_s: 40,
      },
      {
        warnings: [
          { code: "chat_missing", reason: "download_failed" },
          { code: "viewer_clips_missing" },
        ] as unknown as ClipContext["warnings"],
        n_viewer_clips_total: 5,
        duration_s: 100,
      },
    );
    expect(estimate.chat.grade).toBeNull();
    expect(estimate.chat.note).toContain("couldn't be downloaded");
    expect(estimate.audio.grade).toBe("B");
    expect(estimate.viewer_clips.grade).toBeNull();
    expect(estimate.viewer_clips.note).toContain("couldn't be fetched");

    const fractional = estimatedGrades(
      { n_viewer_clips: 0.5, start_s: 10, end_s: 40 },
      { n_viewer_clips_total: 10, duration_s: 100 },
    );
    expect(fractional.viewer_clips.grade).toBe("D");
    expect(typeof fractional.viewer_clips.note).toBe("string");
    expect(fractional.viewer_clips.note.length).toBeGreaterThan(0);
  });

  it("uses the lift rule when a clip is rare for a long VOD", () => {
    const estimate = estimatedGrades(
      { n_viewer_clips: 1, start_s: 0, end_s: 10 },
      { n_viewer_clips_total: 10000, duration_s: 36000 },
    );
    expect(estimate.viewer_clips.grade).toBe("D");
    expect(estimate.viewer_clips.note).toMatch(/Clipped less than a typical/);
  });
});
