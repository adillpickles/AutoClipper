import { describe, expect, it } from "vitest";

import {
  channelInputMessage,
  INVALID_CHANNEL_MESSAGE,
  parseChannel,
} from "./channel";

describe("parseChannel with unusual inputs", () => {
  it.each([
    ["@User_001", "user_001"],
    ["  twitch.tv/User_001  ", "user_001"],
    ["https://TWITCH.TV/User_001/", "user_001"],
    ["HTTP://M.TWITCH.TV/User_001/VIDEOS?x=1#y", "user_001"],
    ["www.twitch.tv/user_001/home/", "user_001"],
    ["twitch.tv/user_001/about", "user_001"],
    ["twitch.tv/user_001/schedule", "user_001"],
    ["twitch.tv/user_001/clips", "user_001"],
    ["a".repeat(25), "a".repeat(25)],
    ["videos", "videos"],
    ["@login", "login"],
  ])("parses %j as %j", (raw, expected) => {
    expect(parseChannel(raw)).toBe(expected);
    expect(channelInputMessage(raw)).toBeNull();
  });

  it.each([
    "",
    "   ",
    "@",
    "9000000001",
    "@9000000001",
    "twitch.tv/videos/9000000001",
    "twitch.tv/videos",
    "twitch.tv/directory",
    "twitch.tv/search?term=x",
    "twitch.tv/settings",
    "twitch.tv/user_001/videos/9000000001",
    "twitch.tv/user_001/unknown",
    "twitch.tv/user_001/videos/extra",
    "clips.twitch.tv/Abc",
    "twitch.tv/user_001/clip/Abc",
    "youtube.com/@user_001",
    "youtu.be/AbCdEfGhIjK",
    "bad name",
    "bad-name",
    "bad.name",
    "a".repeat(26),
    "_leading",
    "https://evil.example/twitch.tv/user_001",
    "ftp://twitch.tv/user_001",
  ])("rejects %j", (raw) => {
    expect(parseChannel(raw)).toBeNull();
    expect(channelInputMessage(raw)).not.toBeNull();
  });

  it("explains VODs, clips, other platforms and empty input", () => {
    expect(channelInputMessage("   ")).toMatch(/Paste a Twitch channel link/);
    expect(channelInputMessage("9000000001")).toMatch(/VOD link/);
    expect(channelInputMessage("twitch.tv/videos/9000000001")).toMatch(
      /VOD link/,
    );
    expect(channelInputMessage("https://clips.twitch.tv/Abc")).toMatch(
      /clip link/i,
    );
    expect(
      channelInputMessage("https://m.twitch.tv/user_001/clip/Abc"),
    ).toMatch(/clip link/i);
    expect(channelInputMessage("https://www.youtube.com/@someone")).toMatch(
      /Twitch channels/,
    );
    expect(channelInputMessage("https://youtube.com/shorts/x")).toMatch(
      /Twitch channels/,
    );
    expect(channelInputMessage("not a channel")).toBe(INVALID_CHANNEL_MESSAGE);
    expect(channelInputMessage("https://player.twitch.tv/?channel=x")).toBe(
      INVALID_CHANNEL_MESSAGE,
    );
  });
});
