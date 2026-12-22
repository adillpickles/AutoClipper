// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isAutoProcessVod,
  isNewVod,
  markVodsSeen,
  MAX_SEEN_VODS,
  MAX_TRACKED_CHANNELS,
  parseTrackedChannels,
  readTrackedChannels,
  setAutoProcess,
  startVisitBaseline,
  subscribeTrackedChannels,
  trackChannel,
  trackChannelHref,
  untrackChannel,
  updateChannelInfo,
  VISIT_BASELINE_KEY,
  visitBaseline,
} from "./tracked-channels";

function channel(login: string, display = login) {
  return { login, display_name: display, profile_image_url: null };
}

describe("tracked channels under hostile storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("keeps an in-memory list when localStorage writes fail", () => {
    trackChannel(channel("user_001"));
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    expect(trackChannel(channel("other"))).toBe("added");
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "user_001",
      "other",
    ]);
    setItem.mockRestore();

    const removeItem = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    untrackChannel("user_001");
    untrackChannel("other");
    expect(readTrackedChannels()).toEqual([]);
    removeItem.mockRestore();
  });

  it("returns the cached list when reads throw", () => {
    trackChannel(channel("user_001"));
    const first = readTrackedChannels();
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    expect(readTrackedChannels()).toBe(first);
    getItem.mockRestore();
  });

  it("parses corrupt and unusual stored JSON defensively", () => {
    for (const raw of [
      null,
      "",
      "not json",
      "null",
      "{}",
      "42",
      '"text"',
      "[]",
    ]) {
      expect(parseTrackedChannels(raw)).toEqual([]);
    }
    const parsed = parseTrackedChannels(
      JSON.stringify([
        {
          login: "  Good_One  ",
          display_name: "  Nice  ",
          profile_image_url: "",
          added_at: 123,
          seen_vod_ids: ["1", "", 2, "1"],
          auto_process: { since: "2026-11-28T12:00:00Z", after: 42 },
        },
        { login: "_bad" },
        { login: "a".repeat(26) },
        { login: "a".repeat(25) },
        { login: "good_one" },
      ]),
    );
    expect(parsed.map((entry) => entry.login)).toEqual([
      "good_one",
      "a".repeat(25),
    ]);
    expect(parsed[0]).toEqual({
      login: "good_one",
      display_name: "Nice",
      profile_image_url: null,
      added_at: "",
      seen_vod_ids: ["1", "1"],
      auto_process: {
        since: "2026-11-28T12:00:00Z",
        after: "2026-11-28T12:00:00Z",
      },
    });
  });

  it("trims whitespace display names when tracking and updating", () => {
    trackChannel(channel("user_001", "   "));
    expect(readTrackedChannels()[0].display_name).toBe("user_001");
    trackChannel(channel("user_001", "  Nice Name  "));
    expect(readTrackedChannels()[0].display_name).toBe("Nice Name");
    updateChannelInfo(channel("user_001", "   "));
    expect(readTrackedChannels()[0].display_name).toBe("Nice Name");
  });

  it("keeps the login fallback when display names are null or undefined", () => {
    trackChannel({
      login: "user_002",
      display_name: null as unknown as string,
      profile_image_url: null,
    });
    expect(readTrackedChannels()[0].display_name).toBe("user_002");
    trackChannel(channel("user_002", "Named"));
    updateChannelInfo({
      login: "user_002",
      display_name: undefined as unknown as string,
      profile_image_url: null,
    });
    expect(readTrackedChannels()[0].display_name).toBe("Named");
    updateChannelInfo({
      login: "user_002",
      display_name: null as unknown as string,
      profile_image_url: null,
    });
    expect(readTrackedChannels()[0].display_name).toBe("Named");
  });

  it("keeps only the newest seen VOD ids and caps them", () => {
    trackChannel(channel("user_001"));
    const many = Array.from({ length: MAX_SEEN_VODS + 5 }, (_, i) => `v${i}`);
    markVodsSeen("user_001", many);
    const seen = readTrackedChannels()[0].seen_vod_ids!;
    expect(seen).toHaveLength(MAX_SEEN_VODS);
    expect(seen[0]).toBe("v0");
    expect(seen[MAX_SEEN_VODS - 1]).toBe(`v${MAX_SEEN_VODS - 1}`);
    markVodsSeen("user_001", ["v0", "new"]);
    expect(readTrackedChannels()[0].seen_vod_ids?.[0]).toBe("new");
  });

  it("handles corrupt per-tab baselines and duplicate ids", () => {
    for (const raw of ["not json", "null", "[]", "42"]) {
      window.sessionStorage.setItem(VISIT_BASELINE_KEY, raw);
      expect(visitBaseline("user_001")).toBeNull();
    }
    window.sessionStorage.setItem(
      VISIT_BASELINE_KEY,
      JSON.stringify({ user_001: ["1", 2, "1"], other: "bad" }),
    );
    expect([...(visitBaseline("USER_001") ?? [])]).toEqual(["1"]);
    expect(visitBaseline("other")).toBeNull();

    window.sessionStorage.clear();
    startVisitBaseline("User_001", ["2", "1", "2"]);
    expect([...(visitBaseline("user_001") ?? [])]).toEqual(["2", "1"]);
  });

  it("still tracks when sessionStorage writes throw", () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    expect(() => startVisitBaseline("user_001", ["1"])).not.toThrow();
    expect(visitBaseline("user_001")).toBeNull();
    setItem.mockRestore();
  });

  it("fires on storage clear events and stops after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTrackedChannels(listener);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("handles auto-process flags and link encoding at the edges", () => {
    trackChannel(channel("user_001"));
    setAutoProcess("user_001", true, null, new Date("2026-11-30T09:00:00Z"));
    expect(readTrackedChannels()[0].auto_process).toEqual({
      since: "2026-11-30T09:00:00.000Z",
      after: null,
    });
    expect(
      isAutoProcessVod(readTrackedChannels()[0].auto_process, {
        created_at: "not a date",
      }),
    ).toBe(true);
    setAutoProcess("user_001", false);
    expect(readTrackedChannels()[0].auto_process).toBeNull();
    expect(trackChannelHref("a&b=c")).toBe(
      "/channels?channel=a%26b%3Dc&track=1",
    );
    expect(isNewVod(null, "1")).toBe(false);
    expect(isNewVod(new Set(["1"]), "2")).toBe(true);
    expect(MAX_TRACKED_CHANNELS).toBe(12);
  });
});
