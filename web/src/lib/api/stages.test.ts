import { describe, expect, it } from "vitest";

import {
  EXPORT_STAGES,
  HIGHLIGHTS_STAGES,
  JOB_STAGES,
  LOCAL_AUDIO_MESSAGE,
} from "./stages";

describe("stage lists", () => {
  it("matches the contract's analysis, export and highlights stages", () => {
    expect(JOB_STAGES.map((s) => s.stage)).toEqual([
      "resolving_vod",
      "fetching_clips",
      "downloading_chat",
      "downloading_audio",
      "computing_features",
      "ranking",
    ]);
    expect(EXPORT_STAGES.map((s) => s.stage)).toEqual([
      "obtaining_media",
      "transcribing",
      "rendering",
    ]);
    expect(HIGHLIGHTS_STAGES.map((s) => s.stage)).toEqual([
      "obtaining_media",
      "transcribing",
      "rendering",
    ]);
    for (const stages of [JOB_STAGES, EXPORT_STAGES, HIGHLIGHTS_STAGES]) {
      expect(new Set(stages.map((s) => s.stage)).size).toBe(stages.length);
      for (const stage of stages) {
        expect(stage.message.trim().length).toBeGreaterThan(0);
      }
    }
    expect(LOCAL_AUDIO_MESSAGE).toBe("Converting the video's audio");
  });
});
