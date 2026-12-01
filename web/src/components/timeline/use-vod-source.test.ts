import { describe, expect, it } from "vitest";

import { hasOwnVideo } from "./use-vod-source";

describe("hasOwnVideo", () => {
  it("knows a job given a file on the server", () => {
    expect(hasOwnVideo({ video_path: "D:/videos/stream.mp4" })).toBe(true);
  });

  it("knows an upload once the job says where its video came from", () => {
    expect(hasOwnVideo({ video_path: null, video_source: "upload" })).toBe(
      true,
    );
    expect(hasOwnVideo({ video_path: null, video_source: "file" })).toBe(true);
  });

  it("can't tell an upload from a download without that", () => {
    expect(hasOwnVideo({ video_path: null })).toBe(false);
    expect(hasOwnVideo({ video_path: null, video_source: "download" })).toBe(
      false,
    );
    expect(hasOwnVideo({})).toBe(false);
  });
});
