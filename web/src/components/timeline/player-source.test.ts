import { describe, expect, it } from "vitest";

import {
  MOCK_NOTE,
  playerMode,
  TWITCH_REASONS,
  type Runner,
  type TwitchStatus,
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

function mode(
  overrides: Partial<{
    runner: Runner;
    videoId: string | null;
    videoIdPending: boolean;
    online: boolean;
    twitch: TwitchStatus;
    sources: PreviewSource[];
    previewsAnswered: boolean;
  }> = {},
) {
  return playerMode({
    runner: "pipeline",
    videoId: "2345678901",
    videoIdPending: false,
    online: true,
    twitch: "idle",
    sources: [SEGMENT],
    previewsAnswered: true,
    durationS: 360,
    ...overrides,
  });
}

describe("playerMode", () => {
  it("waits until it knows who runs the jobs", () => {
    expect(mode({ runner: "pending" })).toEqual({ kind: "pending" });
  });

  it("never uses Twitch for mock data, in the browser or from a mock server", () => {
    for (const runner of ["browser-mock", "server-mock"] as const) {
      expect(mode({ runner, sources: [WHOLE] })).toEqual({
        kind: "file",
        note: MOCK_NOTE,
      });
      expect(mode({ runner, sources: [], previewsAnswered: false })).toEqual({
        kind: "pending",
      });
      expect(mode({ runner, sources: [] }).kind).toBe("none");
      // Even a Twitch status left over can't bring it back.
      expect(mode({ runner, twitch: "ready", sources: [WHOLE] }).kind).toBe(
        "file",
      );
    }
  });

  it("plays a whole-VOD file of a real analysis without a note or Twitch", () => {
    expect(mode({ sources: [SEGMENT, WHOLE] })).toEqual({
      kind: "file",
      note: null,
    });
  });

  it("plays the VOD in Twitch once the first preview answer shows no whole file", () => {
    expect(mode({ previewsAnswered: false })).toEqual({ kind: "pending" });
    expect(mode({ videoId: null, videoIdPending: true })).toEqual({
      kind: "pending",
    });
    expect(mode()).toEqual({ kind: "twitch", videoId: "2345678901" });
    // Nothing previewable at all still plays in Twitch.
    expect(mode({ sources: [] })).toEqual({
      kind: "twitch",
      videoId: "2345678901",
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
    const cases: [Parameters<typeof mode>[0], string][] = [
      [{ twitch: "failed" }, TWITCH_REASONS.failed],
      [{ twitch: "timeout" }, TWITCH_REASONS.timeout],
      [{ online: false }, TWITCH_REASONS.offline],
      [{ online: false, twitch: "ready" }, TWITCH_REASONS.offline],
      [{ runner: "unreachable" }, TWITCH_REASONS.unreachable],
      [{ videoId: null }, TWITCH_REASONS.noVideoId],
    ];
    for (const [overrides, reason] of cases) {
      expect(mode(overrides)).toEqual({
        kind: "file",
        note: `${reason}, so only the video around each top moment plays here.`,
      });
    }
  });

  it("says there's nothing to play when Twitch can't and no moment has video", () => {
    expect(mode({ twitch: "failed", sources: [] })).toEqual({
      kind: "none",
      note: `${TWITCH_REASONS.failed}, so there's no video to play here.`,
    });
    // Until the server answers about previews, it may still have some.
    expect(
      mode({ twitch: "failed", sources: [], previewsAnswered: false }),
    ).toEqual({ kind: "pending" });
  });
});
