import { describe, expect, it } from "vitest";

import type { JobSummary } from "@/lib/api/types";
import {
  channelKey,
  isYouTubeJob,
  jobChannels,
  matchesChannel,
  NO_CHANNEL,
  YOUTUBE_CHANNEL_PREFIX,
} from "./job-channels";

function job(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    job_id: "job_1",
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    title: null,
    broadcaster_id: null,
    broadcaster_display_name: null,
    duration_s: null,
    thumbnail_url: null,
    candidate_count: null,
    result_available: true,
    export_count: 0,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-11-26T15:00:00Z",
    started_at: null,
    updated_at: "2026-11-26T15:00:00Z",
    finished_at: null,
    broadcaster_login: null,
    profile_image_url: null,
    ...overrides,
  };
}

describe("channel keys and filters with sparse data", () => {
  it("does not let a blank channel value match unknown jobs", () => {
    const unknown = job({ broadcaster_id: null, broadcaster_login: null });
    expect(matchesChannel(unknown, "")).toBe(false);
    expect(matchesChannel(unknown, "   ")).toBe(false);
    expect(
      matchesChannel(job({ broadcaster_id: "", broadcaster_login: "" }), ""),
    ).toBe(false);
    expect(matchesChannel(unknown, NO_CHANNEL)).toBe(true);
  });

  it("treats empty and missing ids as unknown channels", () => {
    expect(channelKey(job({ broadcaster_id: "", broadcaster_login: "" }))).toBe(
      NO_CHANNEL,
    );
    expect(
      channelKey(job({ broadcaster_id: null, broadcaster_login: "Alpha" })),
    ).toBe("Alpha");
    expect(
      channelKey(
        job({
          video_id: "yt-AbCdEfGhIjK",
          broadcaster_id: "UC123",
          broadcaster_login: "alpha",
        }),
      ),
    ).toBe(`${YOUTUBE_CHANNEL_PREFIX}UC123`);
    expect(
      channelKey(
        job({
          video_id: "yt-AbCdEfGhIjK",
          broadcaster_id: null,
          broadcaster_login: "alpha",
        }),
      ),
    ).toBe(`${YOUTUBE_CHANNEL_PREFIX}alpha`);
  });

  it("detects YouTube ids only for the stored yt- form", () => {
    expect(isYouTubeJob(job({ video_id: "yt-AbCdEfGhIjK" }))).toBe(true);
    expect(isYouTubeJob(job({ video_id: "yt-Ab_d-EfGhIj" }))).toBe(true);
    for (const videoId of [
      "yt-short",
      "yt-AbCdEfGhIjKx",
      "YT-AbCdEfGhIjK",
      "9000000001",
      "",
    ]) {
      expect(isYouTubeJob(job({ video_id: videoId }))).toBe(false);
    }
  });
});

describe("jobChannels grouping edge cases", () => {
  it("returns an empty response for no rows and honors jobsPerChannel", () => {
    expect(jobChannels([], 20)).toEqual({ items: [], total: 0 });
    const rows = [
      job({ job_id: "a", broadcaster_id: "1", broadcaster_login: "alpha" }),
      job({ job_id: "b", broadcaster_id: "1", broadcaster_login: "alpha" }),
    ];
    expect(jobChannels(rows, 0).items[0].jobs).toEqual([]);
    expect(jobChannels(rows, 1).items[0].jobs.map((r) => r.job_id)).toEqual([
      "a",
    ]);
  });

  it("joins login-only rows case-insensitively but keeps YouTube separate", () => {
    const rows = [
      job({
        job_id: "new",
        video_id: "yt-AbCdEfGhIjK",
        broadcaster_id: "UC1",
        broadcaster_login: "alpha",
        broadcaster_display_name: "Alpha YT",
      }),
      job({
        job_id: "twitch_id",
        broadcaster_id: "111",
        broadcaster_login: "alpha",
        broadcaster_display_name: "Alpha",
      }),
      job({
        job_id: "login_only",
        broadcaster_login: "ALPHA",
        broadcaster_display_name: "Alpha Old",
      }),
    ];
    const { items } = jobChannels(rows, 5);
    expect(
      items.map((item) => [
        item.key,
        item.channel,
        item.jobs.map((j) => j.job_id),
      ]),
    ).toEqual([
      ["yt:UC1", "yt:UC1", ["new"]],
      ["111", "alpha", ["twitch_id", "login_only"]],
    ]);
  });

  it("takes the newest non-empty channel fields and puts unknown last", () => {
    const rows = [
      job({ job_id: "u", created_at: "2026-11-30T00:00:00Z" }),
      job({
        job_id: "new",
        broadcaster_id: "1",
        broadcaster_login: null,
        broadcaster_display_name: null,
        profile_image_url: null,
        created_at: "2026-11-29T00:00:00Z",
      }),
      job({
        job_id: "old",
        broadcaster_id: "1",
        broadcaster_login: "alpha",
        broadcaster_display_name: "Alpha",
        profile_image_url: "https://example.test/a.png",
        created_at: "2026-11-28T00:00:00Z",
      }),
    ];
    const { items } = jobChannels(rows, 5);
    expect(items.map((item) => item.key)).toEqual(["1", NO_CHANNEL]);
    expect(items[0]).toMatchObject({
      channel: "alpha",
      broadcaster_id: "1",
      broadcaster_login: "alpha",
      broadcaster_display_name: "Alpha",
      profile_image_url: "https://example.test/a.png",
      latest_created_at: "2026-11-29T00:00:00Z",
      vod_count: 2,
    });
  });
});
