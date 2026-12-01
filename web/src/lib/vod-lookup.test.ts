// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import { notifyJobsChanged } from "@/lib/api/events";
import type { VodInfo } from "@/lib/api/types";

import { cachedVodInfo, clearVodLookups, lookupVod } from "./vod-lookup";

const lookup = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({
  getApiClient: () => ({ lookupVod: lookup }),
}));

function info(existing: string | null): VodInfo {
  return {
    video_id: "9000000001",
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

afterEach(() => {
  clearVodLookups();
  lookup.mockReset();
});

describe("lookupVod", () => {
  it("keeps a lookup for the setup page, and asks again once a job changes", async () => {
    lookup.mockResolvedValueOnce(info(null));
    expect((await lookupVod("9000000001")).existing_job_id).toBeNull();
    expect(await lookupVod("9000000001")).toEqual(info(null));
    expect(lookup).toHaveBeenCalledTimes(1);

    // A job was created: "Analyzed before" may now hold, so the next lookup asks the server.
    notifyJobsChanged();
    expect(cachedVodInfo("9000000001")).toBeNull();
    lookup.mockResolvedValueOnce(info("job_1"));
    expect((await lookupVod("9000000001")).existing_job_id).toBe("job_1");
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
