import { describe, expect, it } from "vitest";

import { outputTone, TONE_OUTPUTS, OUTPUT_TONES } from "./output-tone";
import {
  parseTwitchLink,
  TWITCH_LINK_MESSAGE,
  twitchLinkMessage,
} from "./twitch-link";

describe("parseTwitchLink", () => {
  it("reads a VOD link or ID as a VOD", () => {
    expect(parseTwitchLink("https://www.twitch.tv/videos/123?t=1h")).toEqual({
      kind: "vod",
      videoId: "123",
    });
    // A bare number is a VOD ID, never a channel.
    expect(parseTwitchLink(" 2345678901 ")).toEqual({
      kind: "vod",
      videoId: "2345678901",
    });
  });

  it("reads a channel link or login as a channel", () => {
    expect(parseTwitchLink("twitch.tv/User_001/videos")).toEqual({
      kind: "channel",
      channel: "user_001",
    });
    expect(parseTwitchLink("@someone")).toEqual({
      kind: "channel",
      channel: "@someone",
    });
  });

  it("takes nothing else", () => {
    expect(parseTwitchLink("")).toBeNull();
    expect(parseTwitchLink("https://clips.twitch.tv/Abc")).toBeNull();
    expect(parseTwitchLink("twitch.tv/directory")).toBeNull();
  });
});

describe("twitchLinkMessage", () => {
  it("is null for what the box takes", () => {
    expect(twitchLinkMessage("twitch.tv/videos/1")).toBeNull();
    expect(twitchLinkMessage("user_001")).toBeNull();
  });

  it("names both kinds of link, or the specific problem", () => {
    expect(twitchLinkMessage("")).toMatch(
      /VOD or YouTube video link .* channel link/,
    );
    expect(twitchLinkMessage("not a link")).toBe(TWITCH_LINK_MESSAGE);
    for (const text of [
      "twitch.tv/directory",
      "twitch.tv/videos/abc",
      "twitch.tv/12345",
    ]) {
      expect(twitchLinkMessage(text)).toBe(TWITCH_LINK_MESSAGE);
    }
    expect(TWITCH_LINK_MESSAGE).toMatch(
      /^That isn't a stream, video or channel link\./,
    );
    expect(twitchLinkMessage("https://clips.twitch.tv/Abc")).toMatch(
      /clip link/,
    );
    expect(twitchLinkMessage("https://youtu.be/abc")).toMatch(
      /isn't a single video/,
    );
    expect(
      twitchLinkMessage("https://www.youtube.com/shorts/AbCdEfGhIjK"),
    ).toMatch(/Shorts aren't supported/);
    expect(parseTwitchLink("https://youtu.be/AbCdEfGhIjK")).toEqual({
      kind: "vod",
      videoId: "yt-AbCdEfGhIjK",
    });
    expect(twitchLinkMessage("https://player.twitch.tv/?video=1")).toMatch(
      /player embed/,
    );
  });
});

describe("outputTone", () => {
  it("names what a job makes", () => {
    expect(outputTone({ clips: true, highlights: false })).toBe("clips");
    expect(outputTone({ clips: true, highlights: true })).toBe("both");
    expect(outputTone({ clips: false, highlights: true })).toBe("highlights");
    // Nothing asked for reads as clips, the default output.
    expect(outputTone({ clips: false, highlights: false })).toBe("clips");
  });

  it("round-trips through the outputs each tone stands for", () => {
    for (const tone of OUTPUT_TONES) {
      expect(outputTone(TONE_OUTPUTS[tone])).toBe(tone);
    }
  });
});
