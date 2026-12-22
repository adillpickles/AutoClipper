// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notifyJobsChanged } from "@/lib/api/events";
import type { VodInfo } from "@/lib/api/types";

import {
  cachedVodInfo,
  clearVodLookups,
  LINK_ERROR_CODES,
  lookupVod,
} from "./vod-lookup";

const lookup = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({
  getApiClient: () => ({ lookupVod: lookup }),
}));

function info(videoId = "9000000001", existing: string | null = null): VodInfo {
  return {
    video_id: videoId,
    title: "Synthetic stream 1",
    broadcaster_id: "9100000001",
    broadcaster_login: "user_001",
    broadcaster_display_name: "user_001",
    profile_image_url: null,
    created_at: "2026-10-12T18:00:00Z",
    duration_s: 360,
    thumbnail_url: null,
    existing_job_id: existing,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-04T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  clearVodLookups();
  lookup.mockReset();
});

describe("vod lookup cache edges", () => {
  it("stays fresh through 15 seconds and expires after", async () => {
    lookup.mockResolvedValueOnce(info());
    await lookupVod("9000000001");
    expect(cachedVodInfo("9000000001")).toEqual(info());
    vi.advanceTimersByTime(15_000);
    expect(cachedVodInfo("9000000001")).toEqual(info());
    vi.advanceTimersByTime(1);
    expect(cachedVodInfo("9000000001")).toBeNull();
  });

  it("bypasses the cache with fresh and caches only successful answers", async () => {
    lookup.mockResolvedValueOnce(info("9000000001", null));
    await lookupVod("9000000001");
    lookup.mockResolvedValueOnce(info("9000000001", "job_1"));
    expect(
      (await lookupVod("9000000001", { fresh: true })).existing_job_id,
    ).toBe("job_1");
    expect(cachedVodInfo("9000000001")?.existing_job_id).toBe("job_1");

    clearVodLookups();
    lookup.mockRejectedValueOnce(new Error("offline"));
    await expect(lookupVod("9000000001")).rejects.toThrow("offline");
    expect(cachedVodInfo("9000000001")).toBeNull();
  });

  it("caches under the returned video id and clears on job events", async () => {
    lookup.mockResolvedValueOnce(info("9000000002", null));
    await lookupVod("https://twitch.tv/videos/9000000002");
    expect(cachedVodInfo("9000000002")).not.toBeNull();
    expect(cachedVodInfo("https://twitch.tv/videos/9000000002")).toBeNull();
    notifyJobsChanged();
    expect(cachedVodInfo("9000000002")).toBeNull();
  });

  it("recognizes link-specific error codes", () => {
    for (const code of [
      "invalid_vod_link",
      "vod_unavailable",
      "vod_not_found",
      "vod_unsupported",
    ]) {
      expect(LINK_ERROR_CODES.has(code)).toBe(true);
    }
    expect(LINK_ERROR_CODES.has("upstream_unavailable")).toBe(false);
  });
});
