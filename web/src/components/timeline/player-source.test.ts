import { describe, expect, it } from "vitest";

import {
  MOCK_NO_VIDEO_NOTE,
  MOCK_NOTE,
  playerMode,
  SAMPLE_NO_VIDEO_NOTE,
  SAMPLE_NOTE,
  TWITCH_REASONS,
  wantsPreviews,
  type PlayerInputs,
} from "./player-source";
import type { PreviewSource } from "./use-preview-media";

const WHOLE: PreviewSource = {
  candidateId: "c001",
  url: "/media/whole.mp4",
  startS: 0,
  endS: 360,
};
const SEGMENT: PreviewSource = {
  candidateId: "c001",
  url: "/media/seg.mp4",
  startS: 100,
  endS: 170,
};

function inputs(overrides: Partial<PlayerInputs> = {}): PlayerInputs {
  return {
    runner: "pipeline",
    videoId: "2345678901",
    videoIdPending: false,
    localFile: false,
    online: true,
    twitch: "idle",
    sources: [],
    previewsAnswered: false,
    durationS: 360,
    gaveUp: false,
    ...overrides,
  };
}

const mode = (overrides: Partial<PlayerInputs> = {}) =>
  playerMode(inputs(overrides));
const wants = (overrides: Partial<PlayerInputs> = {}) =>
  wantsPreviews(inputs(overrides));

describe("playerMode", () => {
  it("waits until it knows who runs the jobs", () => {
    expect(mode({ runner: "pending" })).toEqual({ kind: "pending" });
  });

  it("never uses Twitch in sample mode: the video around each moment plays (#347)", () => {
    const runner = "sample" as const;
    expect(mode({ runner, sources: [SEGMENT] })).toEqual({
      kind: "file",
      note: SAMPLE_NOTE,
    });
    expect(mode({ runner })).toEqual({ kind: "pending" });
    expect(mode({ runner, previewsAnswered: true })).toEqual({
      kind: "none",
      note: SAMPLE_NO_VIDEO_NOTE,
    });
    expect(mode({ runner, twitch: "ready", sources: [SEGMENT] }).kind).toBe(
      "file",
    );
    expect(wants({ runner })).toBe(true);
  });

  it("never uses Twitch for mock data, in the browser or from a mock server", () => {
    for (const runner of ["browser-mock", "server-mock"] as const) {
      expect(mode({ runner, sources: [WHOLE] })).toEqual({
        kind: "file",
        note: MOCK_NOTE,
      });
      expect(mode({ runner })).toEqual({ kind: "pending" });
      expect(mode({ runner, previewsAnswered: true })).toEqual({
        kind: "none",
        note: MOCK_NO_VIDEO_NOTE,
      });
      // Even a Twitch status left over can't bring it back.
      expect(mode({ runner, twitch: "ready", sources: [WHOLE] }).kind).toBe(
        "file",
      );
    }
  });

  it("plays a real analysis in Twitch straight away, without waiting for the moments' media", () => {
    expect(mode()).toEqual({ kind: "twitch", videoId: "2345678901" });
    expect(mode({ sources: [SEGMENT], previewsAnswered: true })).toEqual({
      kind: "twitch",
      videoId: "2345678901",
    });
    // Only the job's video ID is waited for.
    expect(mode({ videoId: null, videoIdPending: true })).toEqual({
      kind: "pending",
    });
  });

  it("plays a job's local file as the whole VOD, once the server offers it", () => {
    expect(mode({ localFile: true })).toEqual({ kind: "pending" });
    expect(
      mode({ localFile: true, sources: [WHOLE], previewsAnswered: true }),
    ).toEqual({ kind: "file", note: null });
    // The file isn't offered (still being prepared, or gone): Twitch plays the VOD.
    expect(mode({ localFile: true, previewsAnswered: true })).toEqual({
      kind: "twitch",
      videoId: "2345678901",
    });
    // Any whole-VOD file plays without Twitch, whatever the job said.
    expect(mode({ sources: [WHOLE], previewsAnswered: true })).toEqual({
      kind: "file",
      note: null,
    });
  });

  it("never puts a YouTube video in Twitch's player (#376)", () => {
    const youtube = { videoId: "yt-AbCdEfGhIjK", localFile: true };
    expect(mode(youtube)).toEqual({ kind: "pending" });
    expect(
      mode({ ...youtube, sources: [WHOLE], previewsAnswered: true }),
    ).toEqual({ kind: "file", note: null });
    // Only a moment's file arrived first: it plays, never Twitch.
    expect(
      mode({ ...youtube, sources: [SEGMENT], previewsAnswered: true }),
    ).toEqual({
      kind: "file",
      note: `${TWITCH_REASONS.youtube}, so only the video around each top moment plays here.`,
    });
    expect(mode({ ...youtube, twitch: "ready", sources: [WHOLE] }).kind).toBe(
      "file",
    );
    expect(mode({ ...youtube, previewsAnswered: true }).kind).toBe("none");
    expect(wants(youtube)).toBe(true);
  });

  it("tells a YouTube copy still being prepared from one that can't play (#376)", () => {
    const youtube = { videoId: "yt-AbCdEfGhIjK", localFile: true };
    // No answer yet after the wait: the copy is still being prepared, or the server is slow.
    expect(mode({ ...youtube, gaveUp: true })).toEqual({
      kind: "none",
      note: `${TWITCH_REASONS.slow}, so there's no video to play here.`,
    });
    // The server answered, and there's no copy to play.
    expect(mode({ ...youtube, previewsAnswered: true, gaveUp: true })).toEqual({
      kind: "none",
      note: `${TWITCH_REASONS.youtube}, so there's no video to play here.`,
    });
    // It turned up after the wait: it plays.
    expect(mode({ ...youtube, sources: [WHOLE], gaveUp: true })).toEqual({
      kind: "file",
      note: null,
    });
  });

  it("keeps Twitch once it is showing, even when a whole file turns up later", () => {
    for (const twitch of ["loading", "ready"] as const) {
      expect(mode({ twitch, sources: [WHOLE] })).toEqual({
        kind: "twitch",
        videoId: "2345678901",
      });
    }
  });

  it("falls back to the moments' video with a line saying why Twitch isn't playing", () => {
    const cases: [Partial<PlayerInputs>, string][] = [
      [{ twitch: "failed" }, TWITCH_REASONS.failed],
      [{ twitch: "timeout" }, TWITCH_REASONS.timeout],
      [{ online: false }, TWITCH_REASONS.offline],
      [{ online: false, twitch: "ready" }, TWITCH_REASONS.offline],
      [{ runner: "unreachable" }, TWITCH_REASONS.unreachable],
      [{ videoId: null }, TWITCH_REASONS.noVideoId],
    ];
    for (const [overrides, reason] of cases) {
      expect(
        mode({ ...overrides, sources: [SEGMENT], previewsAnswered: true }),
      ).toEqual({
        kind: "file",
        note: `${reason}, so only the video around each top moment plays here.`,
      });
      // Until the server answers about the moments, it may still have some.
      expect(mode(overrides)).toEqual({ kind: "pending" });
    }
  });

  it("says there's nothing to play when Twitch can't and no moment has video", () => {
    expect(mode({ twitch: "failed", previewsAnswered: true })).toEqual({
      kind: "none",
      note: `${TWITCH_REASONS.failed}, so there's no video to play here.`,
    });
  });

  it("stops waiting once it gave up, and says what it has", () => {
    // The server never said who runs the jobs.
    expect(mode({ runner: "pending", gaveUp: true })).toEqual({
      kind: "none",
      note: `${TWITCH_REASONS.unreachable}, so there's no video to play here.`,
    });
    // The job lookup never answered.
    expect(mode({ videoId: null, videoIdPending: true, gaveUp: true })).toEqual(
      {
        kind: "none",
        note: `${TWITCH_REASONS.noVideoId}, so there's no video to play here.`,
      },
    );
    // A local file never offered: Twitch plays.
    expect(mode({ localFile: true, gaveUp: true })).toEqual({
      kind: "twitch",
      videoId: "2345678901",
    });
    // Mock media that never answered.
    expect(mode({ runner: "browser-mock", gaveUp: true })).toEqual({
      kind: "none",
      note: MOCK_NO_VIDEO_NOTE,
    });
  });
});

describe("wantsPreviews", () => {
  it("asks for the moments' media for mock data and for a job with a local file", () => {
    expect(wants({ runner: "browser-mock" })).toBe(true);
    expect(wants({ runner: "server-mock" })).toBe(true);
    expect(wants({ localFile: true })).toBe(true);
  });

  it("doesn't ask while Twitch can play a real analysis, or before the runner is known", () => {
    expect(wants()).toBe(false);
    expect(wants({ twitch: "ready" })).toBe(false);
    expect(wants({ videoId: null, videoIdPending: true })).toBe(false);
    expect(wants({ runner: "pending" })).toBe(false);
  });

  it("asks once Twitch can't play", () => {
    for (const overrides of [
      { twitch: "failed" },
      { twitch: "timeout" },
      { online: false },
      { runner: "unreachable" },
      { videoId: null },
    ] as Partial<PlayerInputs>[]) {
      expect(wants(overrides)).toBe(true);
    }
  });
});
