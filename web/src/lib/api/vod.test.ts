import { describe, expect, it } from "vitest";

import {
  hasSupportedVideoExtension,
  isYouTubeVideoId,
  looksAbsolute,
  parseVod,
  videoPageUrl,
  videoFallbackTitle,
  vodInputMessage,
  watchPage,
  YOUTUBE_SHORTS_MESSAGE,
} from "@/lib/api/vod";

describe("parseVod", () => {
  it.each([
    ["9000000001", "9000000001"],
    ["  https://www.twitch.tv/videos/9000000001  ", "9000000001"],
    ["twitch.tv/videos/9000000001/", "9000000001"],
    ["HTTP://M.TWITCH.TV/videos/9000000001?t=1h2m3s", "9000000001"],
    ["https://twitch.tv/videos/9000000001#chat", "9000000001"],
    ["https://www.youtube.com/watch?v=AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["youtube.com/watch?feature=share&v=AbCdEfGhIjK&t=42s", "yt-AbCdEfGhIjK"],
    ["https://m.youtube.com/watch?v=AbCd-fGh_jK", "yt-AbCd-fGh_jK"],
    ["https://youtu.be/AbCdEfGhIjK?si=x", "yt-AbCdEfGhIjK"],
    [
      "https://www.youtube.com/live/AbCdEfGhIjK?feature=share",
      "yt-AbCdEfGhIjK",
    ],
    ["yt-AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
  ])("accepts %s", (input, id) => {
    expect(parseVod(input)).toBe(id);
  });

  it.each([
    "twitch.tv/user_001",
    "v9000000001",
    "https://clips.twitch.tv/Abc",
    "https://www.twitch.tv/user_001/video/9000000001",
    "",
    "https://evil.example/twitch.tv/videos/1",
    "https://www.youtube.com/shorts/AbCdEfGhIjK",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/@somechannel",
    "https://evil.example/youtu.be/AbCdEfGhIjK",
  ])("rejects %s", (input) => {
    expect(parseVod(input)).toBeNull();
  });
});

describe("vodInputMessage", () => {
  it("accepts a parsed VOD link", () => {
    expect(vodInputMessage(" twitch.tv/videos/2345678901 ")).toBeNull();
  });

  it("asks for a link when the field is empty", () => {
    expect(vodInputMessage("  ")).toMatch(/Paste a Twitch VOD link.*YouTube/);
  });

  it("explains a channel page, a clip link, a player embed, and a YouTube link", () => {
    expect(vodInputMessage("https://www.twitch.tv/somechannel")).toMatch(
      /channel page/,
    );
    expect(vodInputMessage("https://www.twitch.tv/somechannel/videos")).toMatch(
      /channel page/,
    );
    expect(
      vodInputMessage("https://www.twitch.tv/somechannel/clip/SomeSlug"),
    ).toMatch(/clip link/);
    expect(
      vodInputMessage("https://m.twitch.tv/somechannel/clip/SomeSlug"),
    ).toMatch(/clip link/);
    expect(vodInputMessage("https://clips.twitch.tv/AbcdEfgh")).toMatch(
      /clip link/,
    );
    expect(vodInputMessage("https://player.twitch.tv/?video=v12345")).toMatch(
      /player embed/,
    );
    expect(vodInputMessage("https://youtu.be/dQw4w9WgXcQ")).toBeNull();
    expect(vodInputMessage("https://www.youtube.com/@someone")).toMatch(
      /isn't a single video/,
    );
    expect(vodInputMessage("https://youtube.com/shorts/AbCdEfGhIjK")).toBe(
      YOUTUBE_SHORTS_MESSAGE,
    );
    expect(vodInputMessage("https://example.com/clips.twitch.tv")).toMatch(
      /isn't a stream or video link/,
    );
  });

  it("uses the invalid-link message for malformed Twitch VOD paths", () => {
    expect(vodInputMessage("https://www.twitch.tv/videos/v12345")).toMatch(
      /isn't a stream or video link/,
    );
    expect(
      vodInputMessage("https://www.twitch.tv/videos/2345678901/extra"),
    ).toMatch(/isn't a stream or video link/);
    expect(
      vodInputMessage("https://www.twitch.tv/user_001/video/9000000001"),
    ).toMatch(/isn't a stream or video link/);
  });

  it("falls back to the server's invalid-link message", () => {
    expect(vodInputMessage("not a link")).toMatch(
      /isn't a stream or video link/,
    );
  });
});

describe("YouTube video IDs", () => {
  it("tells YouTube IDs from Twitch ones and links each to its page", () => {
    expect(isYouTubeVideoId("yt-AbCdEfGhIjK")).toBe(true);
    expect(isYouTubeVideoId("9000000001")).toBe(false);
    expect(isYouTubeVideoId("yt-short")).toBe(false);
    expect(videoPageUrl("yt-AbCdEfGhIjK")).toBe(
      "https://www.youtube.com/watch?v=AbCdEfGhIjK",
    );
    expect(videoPageUrl("9000000001")).toBe(
      "https://www.twitch.tv/videos/9000000001",
    );
    expect(watchPage("yt-AbCdEfGhIjK")?.site).toBe("YouTube");
    expect(watchPage("9000000001")?.site).toBe("Twitch");
    expect(watchPage("mock-vod")).toBeNull();
    expect(videoFallbackTitle("yt-AbCdEfGhIjK")).toBe(
      "YouTube video AbCdEfGhIjK",
    );
    expect(videoFallbackTitle("9000000001")).toBe("VOD 9000000001");
  });
});

describe("looksAbsolute", () => {
  it.each([
    "/Users/me/vod.mp4",
    "C:\\Videos\\vod.mp4",
    "d:/vod.mp4",
    "\\\\server\\share\\vod.mp4",
  ])("accepts %s", (path) => expect(looksAbsolute(path)).toBe(true));

  it.each(["vod.mp4", "./vod.mp4", "Videos\\vod.mp4"])("rejects %s", (path) =>
    expect(looksAbsolute(path)).toBe(false),
  );
});

describe("hasSupportedVideoExtension", () => {
  it.each(["vod.mp4", "stream.MKV", "capture.ts", "clip.mov", "vod.webm"])(
    "accepts %s",
    (name) => expect(hasSupportedVideoExtension(name)).toBe(true),
  );

  it.each(["notes.txt", "audio.wav", "archive.zip", "noext", ".mp4"])(
    "rejects %s",
    (name) => expect(hasSupportedVideoExtension(name)).toBe(false),
  );
});
