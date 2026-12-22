import { describe, expect, it } from "vitest";

import { JOB_STAGES } from "@/lib/api/stages";
import type { AnalysisWarning, Progress } from "@/lib/api/types";

import {
  announcement,
  hasOwnVideo,
  locate,
  queueLine,
  renderAbout,
  stageFraction,
  stepFraction,
  stepPercent,
  stepStatuses,
  stepWarning,
  warningReason,
  STEPS,
} from "./steps";

function progress(stage: string, overrides: Partial<Progress> = {}): Progress {
  const index = JOB_STAGES.findIndex((s) => s.stage === stage) + 1;
  return {
    stage,
    stage_index: index,
    stage_count: 6,
    stage_fraction: null,
    message: JOB_STAGES[index - 1]?.message ?? "",
    overall_fraction: null,
    eta_s: null,
    ...overrides,
  };
}

const label = (index: number | undefined) =>
  index === undefined ? undefined : STEPS[index].label;

describe("locate", () => {
  it("puts the contract's six stages on the first four steps", () => {
    expect(
      JOB_STAGES.map((s) => label(locate(progress(s.stage))?.index)),
    ).toEqual(["Fetch", "Fetch", "Chat", "Audio", "Analyze", "Analyze"]);
  });

  it("says what each stage is doing in plain words", () => {
    expect(locate(progress("downloading_audio"))?.activity).toBe(
      "Downloading the stream's audio",
    );
    expect(locate(progress("fetching_clips"))?.activity).toBe(
      "Collecting the clips viewers made",
    );
  });

  it("places a stage it doesn't know by its share of the server's stages", () => {
    const unknown = (at: number, count: number, message = "Thinking hard") =>
      locate({
        stage: "something_new",
        stage_index: at,
        stage_count: count,
        stage_fraction: null,
        message,
      });
    expect(label(unknown(1, 7)?.index)).toBe("Fetch");
    expect(label(unknown(4, 7)?.index)).toBe("Audio");
    expect(label(unknown(7, 7)?.index)).toBe("Analyze");
    // Past the end, or with no count, it still lands on a step.
    expect(label(unknown(9, 7)?.index)).toBe("Analyze");
    expect(label(unknown(0, 0)?.index)).toBe("Fetch");
    // In the server's own words, or a plain "Working".
    expect(unknown(4, 7)?.activity).toBe("Thinking hard");
    expect(unknown(4, 7, "  ")?.activity).toBe("Working");
  });

  it("is null without progress", () => {
    expect(locate(null)).toBeNull();
  });
});

describe("stepStatuses", () => {
  it("ticks the steps before the current one and leaves Render upcoming", () => {
    expect(
      stepStatuses({
        state: "running",
        progress: progress("downloading_audio"),
      }),
    ).toEqual(["done", "done", "current", "upcoming", "upcoming"]);
  });

  it("starts at Fetch when a running job has no progress yet", () => {
    expect(stepStatuses({ state: "running", progress: null })).toEqual([
      "current",
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
  });

  it("leaves every step upcoming while queued", () => {
    expect(stepStatuses({ state: "queued", progress: null })).toEqual(
      STEPS.map(() => "upcoming"),
    );
  });

  it("marks where a failed job stopped", () => {
    expect(
      stepStatuses({ state: "failed", progress: progress("downloading_chat") }),
    ).toEqual(["done", "failed", "upcoming", "upcoming", "upcoming"]);
    // Failed before it started: nothing to mark.
    expect(stepStatuses({ state: "failed", progress: null })).toEqual(
      STEPS.map(() => "upcoming"),
    );
  });
});

describe("stageFraction", () => {
  it("passes a measured share through, clamped, and null otherwise", () => {
    expect(
      stageFraction(progress("downloading_audio", { stage_fraction: 0.42 })),
    ).toBe(0.42);
    expect(
      stageFraction(progress("downloading_audio", { stage_fraction: 1.3 })),
    ).toBe(1);
    expect(
      stageFraction(progress("downloading_audio", { stage_fraction: -1 })),
    ).toBe(0);
    expect(stageFraction(progress("downloading_audio"))).toBeNull();
    expect(
      stageFraction(
        progress("downloading_audio", { stage_fraction: Number.NaN }),
      ),
    ).toBeNull();
    expect(stageFraction(null)).toBeNull();
  });
});

describe("queueLine", () => {
  it("says the place in line the way the library's tiles do", () => {
    expect(queueLine(1)).toBe("Queued · 1st in line");
    expect(queueLine(2)).toBe("Queued · 2nd in line");
    expect(queueLine(13)).toBe("Queued · 13th in line");
    expect(queueLine(null)).toBe("Queued");
    expect(queueLine(undefined)).toBe("Queued");
    expect(queueLine(0)).toBe("Queued");
  });
});

describe("announcement", () => {
  it("names the step and what it's doing", () => {
    expect(
      announcement({
        state: "running",
        progress: progress("downloading_audio", { stage_fraction: 0.3 }),
        queue_position: null,
      }),
    ).toBe("Audio: downloading the stream's audio");
  });

  it("doesn't change with the percentage", () => {
    const at = (fraction: number) =>
      announcement({
        state: "running",
        progress: progress("downloading_audio", {
          stage_fraction: fraction,
          eta_s: 300 - fraction * 100,
        }),
        queue_position: null,
      });
    expect(at(0.1)).toBe(at(0.9));
  });

  it("says the place in line while queued, and that it's starting without progress", () => {
    expect(
      announcement({ state: "queued", progress: null, queue_position: 3 }),
    ).toBe("Queued · 3rd in line");
    expect(
      announcement({ state: "running", progress: null, queue_position: null }),
    ).toBe("Starting the analysis");
  });
});

describe("renderAbout", () => {
  it("follows what the job asked for", () => {
    const options = (clips: boolean, highlights: boolean) => ({
      range_start_s: null,
      range_end_s: null,
      clip_length: "auto" as const,
      outputs: { clips, highlights },
      layout: null,
      caption_style: null,
      captions: null,
    });
    expect(renderAbout(undefined)).toBe("Your top clips");
    expect(renderAbout(options(true, false))).toBe("Your top clips");
    expect(renderAbout(options(true, false), 3 * 3600)).toBe(
      "Your top 12 clips",
    );
    expect(
      renderAbout({ ...options(true, true), clip_count: 7 }, 3 * 3600),
    ).toBe("Your top 7 clips and a highlights video");
    expect(renderAbout(options(false, true))).toBe("Your highlights video");
    expect(renderAbout(options(false, false))).toBe(
      "No automatic clips or video",
    );
  });
});

describe("stepWarning", () => {
  it("puts each degradation on the step it came from", () => {
    const warnings = [
      { code: "chat_missing", message: "…" },
      { code: "audio_partly_muted", message: "…" },
    ];
    expect(stepWarning("chat", warnings)).toBe("No chat replay for this VOD");
    expect(stepWarning("audio", warnings)).toBe(
      "Twitch muted parts of the audio",
    );
    expect(stepWarning("fetch", warnings)).toBeNull();
    expect(stepWarning("analyze", warnings)).toBeNull();
    expect(
      stepWarning("fetch", [{ code: "viewer_clips_missing", message: "…" }]),
    ).toBe("Viewer clips not available");
  });

  it("tells a failed chat download from a VOD without a chat replay", () => {
    // `reason` is optional (older servers and results don't send it), so the type is widened.
    const chat = (reason?: unknown) =>
      stepWarning("chat", [
        {
          code: "chat_missing",
          message: "…",
          ...(reason === undefined ? {} : { reason }),
        } as AnalysisWarning,
      ]);
    expect(chat("download_failed")).toBe("Chat couldn't be downloaded");
    expect(chat("no_replay")).toBe("No chat replay for this VOD");
    expect(chat()).toBe("No chat replay for this VOD");
    expect(chat(null)).toBe("No chat replay for this VOD");
    expect(chat("something_new")).toBe("No chat replay for this VOD");
    expect(warningReason({ code: "chat_missing", message: "…" })).toBeNull();
  });

  it("tells a failed audio download from a VOD without audio", () => {
    const audio = (reason?: unknown) =>
      stepWarning("audio", [
        {
          code: "audio_missing",
          message: "…",
          ...(reason === undefined ? {} : { reason }),
        } as AnalysisWarning,
      ]);
    expect(audio("download_failed")).toBe("Audio couldn't be downloaded");
    expect(audio()).toBe("No audio for this VOD");
    expect(audio(null)).toBe("No audio for this VOD");
    expect(audio("something_new")).toBe("No audio for this VOD");
  });
});

describe("the audio step of a job with its own video", () => {
  it("says it converts the file's audio instead of downloading it", () => {
    expect(hasOwnVideo({ video_path: "D:/vods/stream.mp4" })).toBe(true);
    expect(hasOwnVideo({ video_path: null })).toBe(false);
    expect(hasOwnVideo({})).toBe(false);
    expect(
      locate(progress("downloading_audio"), { ownVideo: true })?.activity,
    ).toBe("Converting the video's audio");
    expect(locate(progress("downloading_audio"))?.activity).toBe(
      "Downloading the stream's audio",
    );
  });

  it("takes the server's own words when they differ from the contract's", () => {
    expect(
      locate(progress("downloading_audio", { message: "Converting audio" }))
        ?.activity,
    ).toBe("Converting audio");
  });

  it("is announced the same way", () => {
    expect(
      announcement({
        state: "running",
        progress: progress("downloading_audio"),
        queue_position: null,
        video_path: "D:/vods/stream.mp4",
      }),
    ).toBe("Audio: converting the video's audio");
  });
});

describe("stepFraction", () => {
  it("places a stage's share within its step, so a two-stage step never resets", () => {
    expect(
      stepFraction(progress("resolving_vod", { stage_fraction: 0.5 })),
    ).toBe(0.25);
    expect(
      stepFraction(progress("fetching_clips", { stage_fraction: 0 })),
    ).toBe(0.5);
    expect(stepFraction(progress("ranking", { stage_fraction: 0.5 }))).toBe(
      0.75,
    );
    expect(
      stepFraction(progress("downloading_audio", { stage_fraction: 0.42 })),
    ).toBe(0.42);
    expect(stepFraction(progress("ranking"))).toBeNull();
  });

  it("gives an unknown stage its own share", () => {
    expect(
      stepFraction({
        stage: "something_new",
        stage_index: 2,
        stage_count: 7,
        stage_fraction: 0.3,
        message: "",
      }),
    ).toBe(0.3);
  });
});

describe("stepPercent", () => {
  it("rounds down and stops at 99 while the step runs", () => {
    expect(stepPercent(0.42)).toBe(42);
    expect(stepPercent(0.29)).toBe(29);
    expect(stepPercent(0.996)).toBe(99);
    expect(stepPercent(1)).toBe(99);
    expect(stepPercent(0)).toBe(0);
  });
});

describe("announcements of a two-stage step", () => {
  it("are the same for both stages, so the step is announced once", () => {
    const at = (stage: string) =>
      announcement({
        state: "running",
        progress: progress(stage),
        queue_position: null,
      });
    expect(at("resolving_vod")).toBe(at("fetching_clips"));
    expect(at("computing_features")).toBe(at("ranking"));
    expect(at("ranking")).toBe("Analyze: finding the moments that stand out");
  });
});

describe("a YouTube video's steps (#376)", () => {
  it("says what each stage does for a YouTube video", () => {
    const youtube = { youtube: true };
    expect(locate(progress("downloading_chat"), youtube)?.activity).toBe(
      "Downloading chat replay",
    );
    expect(locate(progress("downloading_audio"), youtube)?.activity).toBe(
      "Downloading the video",
    );
    expect(
      announcement({
        state: "running",
        progress: progress("downloading_audio"),
        queue_position: null,
        video_id: "yt-AbCdEfGhIjK",
      }),
    ).toBe("Audio: downloading the video");
  });

  it("says a YouTube job given its own video file converts it, as the server says", () => {
    // An upload keeps `video_path` null (§ 3.2), and nothing is downloaded for it.
    const converting = progress("downloading_audio", {
      message: "Converting the video's audio",
    });
    expect(locate(converting, { youtube: true })?.activity).toBe(
      "Converting the video's audio",
    );
    expect(
      announcement({
        state: "running",
        progress: converting,
        queue_position: null,
        video_id: "yt-AbCdEfGhIjK",
        video_path: null,
      }),
    ).toBe("Audio: converting the video's audio");
    // The contract's own message still reads as the download it is for a YouTube video.
    expect(
      locate(progress("downloading_audio"), { youtube: true })?.activity,
    ).toBe("Downloading the video");
    // An upload with `video_path: null` is also recognized as having its own video.
    expect(hasOwnVideo({ video_path: null, video_source: "upload" })).toBe(
      true,
    );
    expect(hasOwnVideo({ video_path: null, video_source: "file" })).toBe(true);
    expect(hasOwnVideo({ video_path: null, video_source: "download" })).toBe(
      false,
    );
  });

  it("says when a finished Fetch step found no Most replayed data", () => {
    const missing = [
      {
        code: "most_replayed_missing",
        message: "YouTube has no Most replayed data for this video.",
      },
    ];
    expect(stepWarning("fetch", missing)).toBe(
      "Most replayed data not available",
    );
    expect(stepWarning("analyze", missing)).toBeNull();
  });

  it("calls a YouTube video a video when its audio is missing", () => {
    const missing = [{ code: "audio_missing", message: "No audio." }];
    expect(stepWarning("audio", missing, { youtube: true })).toBe(
      "No audio for this video",
    );
    expect(stepWarning("audio", missing)).toBe("No audio for this VOD");
  });

  it("leaves a Twitch VOD's words alone", () => {
    expect(locate(progress("downloading_chat"))?.activity).not.toMatch(
      /YouTube/,
    );
  });
});
