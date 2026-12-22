import { describe, expect, it } from "vitest";

import {
  channelInfoKey,
  channelInputMessage,
  channelText,
  isYouTubeChannel,
  parseChannel,
} from "@/lib/api/channel";

describe("parseChannel", () => {
  it.each([
    ["user_001", "user_001"],
    ["  User_001  ", "user_001"],
    ["https://www.twitch.tv/user_001", "user_001"],
    ["http://twitch.tv/User_001/", "user_001"],
    ["twitch.tv/user_001", "user_001"],
    ["m.twitch.tv/User_001/videos?filter=archives&sort=time", "user_001"],
    ["https://www.twitch.tv/user_001/about#bio", "user_001"],
    ["https://www.twitch.tv/user_001/home", "user_001"],
    ["https://www.twitch.tv/user_001/schedule", "user_001"],
    ["https://www.twitch.tv/user_001/clips", "user_001"],
  ])("parses %s as %s", (raw, expected) => {
    expect(parseChannel(raw)).toBe(expected);
    expect(channelInputMessage(raw)).toBeNull();
  });

  it.each([
    "",
    "   ",
    "9000000001",
    "https://www.twitch.tv/videos/9000000001",
    "twitch.tv/videos",
    "https://www.twitch.tv/directory",
    "directory",
    "Settings",
    "https://clips.twitch.tv/SomeClip",
    "https://www.twitch.tv/user_001/clip/SomeClip",
    "bad name",
    "a".repeat(26),
    "_leading",
  ])("rejects %s", (raw) => {
    expect(parseChannel(raw)).toBeNull();
    expect(channelInputMessage(raw)).not.toBeNull();
  });

  it("explains VOD links, clip links and other platforms specifically", () => {
    expect(
      channelInputMessage("https://www.twitch.tv/videos/9000000001"),
    ).toMatch(/VOD link/);
    expect(channelInputMessage("9000000001")).toMatch(/VOD link/);
    expect(channelInputMessage("https://clips.twitch.tv/ClipSlug")).toMatch(
      /clip link/i,
    );
    expect(channelInputMessage("https://youtu.be/AbCdEfGhIjK")).toMatch(
      /video link/,
    );
    expect(
      channelInputMessage("https://www.youtube.com/playlist?list=PL1"),
    ).toMatch(/YouTube link isn't a channel/);
  });
});

const CHANNEL_ID = "UCMockVideos000000000000";

describe("parseChannel with a YouTube channel", () => {
  it.each([
    ["@Mock_Videos", "@mock_videos"],
    ["https://www.youtube.com/@MockVideos", "@mockvideos"],
    ["youtube.com/@mockvideos/streams?view=0", "@mockvideos"],
    ["m.youtube.com/%40mockvideos/", "@mockvideos"],
    ["https://www.youtube.com/@%E6%97%A5%E6%9C%AC", "@\u65e5\u672c"],
    // Refused as a bare @name, but a full link is clear.
    ["www.youtube.com/@login", "youtube.com/@login"],
    [`https://www.youtube.com/channel/${CHANNEL_ID}`, `yt:${CHANNEL_ID}`],
    [`yt:${CHANNEL_ID}`, `yt:${CHANNEL_ID}`],
    ["https://www.youtube.com/c/MockVideos", "youtube.com/c/MockVideos"],
    ["youtube.com/user/MockVideos/videos", "youtube.com/user/MockVideos"],
  ])("parses %s as %s", (raw, expected) => {
    expect(parseChannel(raw)).toBe(expected);
    expect(channelInputMessage(raw)).toBeNull();
    // What it gives stands for the same channel when it's read again.
    expect(parseChannel(expected)).toBe(expected);
  });

  it.each([
    "@",
    "@login",
    "@two words",
    "@me@example.com",
    "youtube.com/",
    "youtube.com/@a%2Fb",
    "youtube.com/%E0%A4%A",
    "youtube.com/channel/UCshort",
    "youtube.com/feed/subscriptions",
    "https://youtube.com.example/@mockvideos",
    "yt:mock_videos",
  ])("rejects %s", (raw) => {
    expect(parseChannel(raw)).toBeNull();
    expect(channelInputMessage(raw)).not.toBeNull();
  });

  it("keys a channel by its site, so a handle never matches a login", () => {
    const youtube = channelInfoKey({
      platform: "youtube",
      broadcaster_id: CHANNEL_ID,
      login: "samename",
    });
    const twitch = channelInfoKey({ login: "SameName" });
    expect(youtube).toBe(`yt:${CHANNEL_ID}`);
    expect(twitch).toBe("samename");
    expect(isYouTubeChannel(youtube)).toBe(true);
    expect(isYouTubeChannel(twitch)).toBe(false);
    expect(channelText(youtube)).toBe(`youtube.com/channel/${CHANNEL_ID}`);
    expect(channelText(twitch)).toBe("samename");
  });
});
