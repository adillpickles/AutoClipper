import { describe, expect, it } from "vitest";

import {
  hasSupportedVideoExtension,
  INVALID_VOD_MESSAGE,
  isVodFormatExample,
  isYouTubeVideoId,
  looksAbsolute,
  parseVod,
  PLAYER_EMBED_MESSAGE,
  SUPPORTED_VIDEO_EXTENSIONS,
  VIDEO_FILE_ACCEPT,
  videoPageUrl,
  vodInputMessage,
  VOD_FORMAT_EXAMPLES,
  watchPage,
  YOUTUBE_NOT_VIDEO_MESSAGE,
  YOUTUBE_SHORTS_MESSAGE,
} from "./vod";

describe("parseVod with unusual Twitch links", () => {
  it.each([
    ["1", "1"],
    ["0001", "0001"],
    ["\u00a0 twitch.tv/videos/42 \u00a0", "42"],
    ["TWITCH.TV/VIDEOS/42", "42"],
    ["http://www.twitch.tv/videos/42/", "42"],
    ["m.twitch.tv/videos/42?t=1h2m3s", "42"],
    ["https://twitch.tv/videos/42?t=1h#chat", "42"],
    ["https://twitch.tv/videos/42/?a=b", "42"],
    ["https://twitch.tv/videos/42#", "42"],
  ])("accepts %j as %s", (input, expected) => {
    expect(parseVod(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "v123",
    "https://twitch.tv/videos/",
    "https://twitch.tv/videos/42//",
    "https://twitch.tv/videos/42/extra",
    "https://twitch.tv/videos/42/clip/x",
    "https://clips.twitch.tv/Abc",
    "https://www.twitch.tv/user/videos/42",
    "https://www.twitch.tv/user/video/42",
    "https://player.twitch.tv/?video=v42",
    "https://evil.example/twitch.tv/videos/42",
    "https://twitch.tv.evil.example/videos/42",
    "https://twitch.tv/videos/١٢٣",
    "ftp://twitch.tv/videos/42",
  ])("rejects %j", (input) => {
    expect(parseVod(input)).toBeNull();
  });
});

describe("parseVod with unusual YouTube links", () => {
  it.each([
    ["https://www.youtube.com/watch?v=AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["youtube.com/watch?v=AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["HTTP://M.YOUTUBE.COM/watch?v=AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["music.youtube.com/watch?v=AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["youtube.com/watch/?v=AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["youtube.com/watch?t=42s&v=AbCdEfGhIjK&list=PL1", "yt-AbCdEfGhIjK"],
    ["youtube.com/watch?v=AbCdEfGhIjK#t=5", "yt-AbCdEfGhIjK"],
    ["https://youtu.be/AbCdEfGhIjK?si=x#y", "yt-AbCdEfGhIjK"],
    ["youtu.be/AbCdEfGhIjK/", "yt-AbCdEfGhIjK"],
    [
      "https://www.youtube.com/live/AbCdEfGhIjK/?feature=share",
      "yt-AbCdEfGhIjK",
    ],
    ["m.youtube.com/live/AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["yt-AbCdEfGhIjK", "yt-AbCdEfGhIjK"],
    ["yt-Ab_d-EfGhIj", "yt-Ab_d-EfGhIj"],
  ])("accepts %j as %s", (input, expected) => {
    expect(parseVod(input)).toBe(expected);
  });

  it.each([
    "youtube.com/watch?v=short",
    "youtube.com/watch?v=AbCdEfGhIjKl",
    "youtube.com/watch?v=AbCdEfGhIj.",
    "youtube.com/watch?x=AbCdEfGhIjK",
    "youtube.com/watch?v=AbCdEfGhIjK/extra",
    "www.youtube.com/shorts/AbCdEfGhIjK",
    "youtube.com/embed/AbCdEfGhIjK",
    "youtube.com/@channel",
    "youtube.com/playlist?list=PL1",
    "youtube.com/results?search_query=x",
    "youtu.be/AbCdEfGhIj",
    "www.youtu.be/AbCdEfGhIjK",
    "evil.example/youtube.com/watch?v=AbCdEfGhIjK",
    "yt-short",
    "YT-AbCdEfGhIjK",
    "yt-AbCdEfGhIjKx",
  ])("rejects %j", (input) => {
    expect(parseVod(input)).toBeNull();
  });
});

describe("video pages and input messages", () => {
  it("recognizes YouTube and Twitch ids", () => {
    expect(isYouTubeVideoId("yt-AbCdEfGhIjK")).toBe(true);
    expect(isYouTubeVideoId("yt-AbCdEfGhIj_")).toBe(true);
    expect(isYouTubeVideoId("yt-short")).toBe(false);
    expect(isYouTubeVideoId("9000000001")).toBe(false);
    expect(isYouTubeVideoId(null)).toBe(false);
    expect(isYouTubeVideoId(undefined)).toBe(false);
    expect(videoPageUrl("yt-AbCdEfGhIjK")).toBe(
      "https://www.youtube.com/watch?v=AbCdEfGhIjK",
    );
    expect(videoPageUrl("9000000001")).toBe(
      "https://www.twitch.tv/videos/9000000001",
    );
    expect(watchPage("yt-AbCdEfGhIjK")).toEqual({
      url: "https://www.youtube.com/watch?v=AbCdEfGhIjK",
      site: "YouTube",
    });
    expect(watchPage("9000000001")).toEqual({
      url: "https://www.twitch.tv/videos/9000000001",
      site: "Twitch",
    });
    for (const id of [
      null,
      undefined,
      "",
      "mock-vod",
      " 9000000001",
      "yt-short",
    ]) {
      expect(watchPage(id)).toBeNull();
    }
  });

  it("explains each kind of wrong input", () => {
    expect(vodInputMessage("   ")).toMatch(/Paste a Twitch VOD link/);
    expect(vodInputMessage(" twitch.tv/videos/42 ")).toBeNull();
    expect(vodInputMessage("https://www.twitch.tv/somechannel")).toMatch(
      /channel page/,
    );
    expect(
      vodInputMessage("https://www.twitch.tv/somechannel/videos/"),
    ).toMatch(/channel page/);
    expect(
      vodInputMessage("https://www.twitch.tv/somechannel/about?x=1"),
    ).toMatch(/channel page/);
    expect(vodInputMessage("https://clips.twitch.tv/Abc")).toMatch(/clip link/);
    expect(
      vodInputMessage("https://www.twitch.tv/somechannel/clip/Abc"),
    ).toMatch(/clip link/);
    expect(vodInputMessage("https://player.twitch.tv/?video=v1")).toBe(
      PLAYER_EMBED_MESSAGE,
    );
    expect(vodInputMessage("youtube.com/shorts/AbCdEfGhIjK")).toBe(
      YOUTUBE_SHORTS_MESSAGE,
    );
    expect(vodInputMessage("https://www.youtube.com/@someone")).toBe(
      YOUTUBE_NOT_VIDEO_MESSAGE,
    );
    expect(vodInputMessage("https://youtu.be/short")).toBe(
      YOUTUBE_NOT_VIDEO_MESSAGE,
    );
    expect(vodInputMessage("not a link")).toBe(INVALID_VOD_MESSAGE);
    expect(vodInputMessage("ftp://twitch.tv/videos/1")).toBe(
      INVALID_VOD_MESSAGE,
    );
    expect(vodInputMessage("javascript:alert(1)")).toBe(INVALID_VOD_MESSAGE);
    expect(vodInputMessage("https://www.twitch.tv/videos/123/extra")).toBe(
      INVALID_VOD_MESSAGE,
    );
    expect(vodInputMessage("https://example.com/twitch.tv")).toBe(
      INVALID_VOD_MESSAGE,
    );
  });

  it("detects placeholder examples only when unchanged", () => {
    for (const example of VOD_FORMAT_EXAMPLES) {
      expect(isVodFormatExample(example)).toBe(true);
      expect(isVodFormatExample(`  ${example}  `)).toBe(true);
    }
    expect(isVodFormatExample("twitch.tv/videos/42")).toBe(false);
    expect(isVodFormatExample("")).toBe(false);
  });
});

describe("local paths and video extensions", () => {
  it.each([
    "/Users/me/vod.mp4",
    "  /Users/me/vod.mp4  ",
    "C:\\Videos\\vod.mp4",
    "d:/vod.mp4",
    "\\\\server\\share\\vod.mp4",
  ])("accepts absolute path %j", (path) => {
    expect(looksAbsolute(path)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "vod.mp4",
    "./vod.mp4",
    "Videos\\vod.mp4",
    "C:",
    "~",
    "http://example.com/vod.mp4",
  ])("rejects relative path %j", (path) => {
    expect(looksAbsolute(path)).toBe(false);
  });

  it("checks supported extensions case-insensitively after trimming", () => {
    for (const ext of SUPPORTED_VIDEO_EXTENSIONS) {
      expect(hasSupportedVideoExtension(`vod${ext.toUpperCase()}`)).toBe(true);
    }
    expect(hasSupportedVideoExtension("  vod.mp4  ")).toBe(true);
    expect(hasSupportedVideoExtension("archive.tar.mp4")).toBe(true);
    for (const name of [
      "",
      "   ",
      "noext",
      ".mp4",
      "vod.mp4.",
      "vod.mp4?x=1",
      "vod.mp4/",
      "notes.txt",
      "audio.wav",
    ]) {
      expect(hasSupportedVideoExtension(name)).toBe(false);
    }
    expect(VIDEO_FILE_ACCEPT).toContain(".mp4");
    expect(VIDEO_FILE_ACCEPT).toContain("video/*");
  });
});
