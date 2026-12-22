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
  TRACKED_CHANNELS_KEY,
  untrackChannel,
  updateChannelInfo,
  VISIT_BASELINE_KEY,
  visitBaseline,
} from "@/lib/tracked-channels";

function channel(login: string, display = login) {
  return { login, display_name: display, profile_image_url: null };
}

function stored(): unknown {
  return JSON.parse(
    window.localStorage.getItem(TRACKED_CHANNELS_KEY) ?? "null",
  );
}

describe("tracked channels", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("starts empty and keeps channels in the order they were tracked", () => {
    expect(readTrackedChannels()).toEqual([]);
    const now = new Date("2026-11-28T12:00:00Z");
    expect(trackChannel(channel("user_001", "User_001"), now)).toBe("added");
    expect(trackChannel(channel("other"), now)).toBe("added");

    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "user_001",
      "other",
    ]);
    expect(readTrackedChannels()[0]).toEqual({
      login: "user_001",
      display_name: "User_001",
      profile_image_url: null,
      added_at: "2026-11-28T12:00:00.000Z",
      seen_vod_ids: null,
      auto_process: null,
    });
    expect(stored()).toHaveLength(2);
  });

  it("returns the same array until the list changes", () => {
    trackChannel(channel("user_001"));
    const first = readTrackedChannels();
    expect(readTrackedChannels()).toBe(first);
    trackChannel(channel("other"));
    expect(readTrackedChannels()).not.toBe(first);
  });

  it("lowercases logins and updates a channel that is already tracked", () => {
    trackChannel(channel("User_001", "User_001"));
    expect(
      trackChannel({
        login: "user_001",
        display_name: "Renamed",
        profile_image_url: "https://example.invalid/a.png",
      }),
    ).toBe("updated");
    expect(readTrackedChannels()).toHaveLength(1);
    expect(readTrackedChannels()[0]).toMatchObject({
      login: "user_001",
      display_name: "Renamed",
      profile_image_url: "https://example.invalid/a.png",
    });
  });

  it(`keeps at most ${MAX_TRACKED_CHANNELS} channels`, () => {
    for (let i = 0; i < MAX_TRACKED_CHANNELS; i += 1) {
      expect(trackChannel(channel(`streamer_${i}`))).toBe("added");
    }
    expect(trackChannel(channel("one_more"))).toBe("full");
    expect(readTrackedChannels()).toHaveLength(MAX_TRACKED_CHANNELS);
    // An already tracked channel can still be refreshed when the list is full.
    expect(trackChannel(channel("streamer_3", "Streamer 3"))).toBe("updated");
  });

  it("untracks a channel and clears the key when the list empties", () => {
    trackChannel(channel("user_001"));
    trackChannel(channel("other"));
    untrackChannel("USER_001");
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);
    untrackChannel("other");
    expect(readTrackedChannels()).toEqual([]);
    expect(window.localStorage.getItem(TRACKED_CHANNELS_KEY)).toBeNull();
  });

  it("updates the name and avatar only of tracked channels", () => {
    updateChannelInfo(channel("nobody"));
    expect(readTrackedChannels()).toEqual([]);

    trackChannel(channel("user_001"));
    const before = readTrackedChannels();
    updateChannelInfo(channel("user_001"));
    expect(readTrackedChannels()).toBe(before);
    updateChannelInfo({
      login: "user_001",
      display_name: "User_001",
      profile_image_url: "https://example.invalid/b.png",
    });
    expect(readTrackedChannels()[0].profile_image_url).toBe(
      "https://example.invalid/b.png",
    );
  });

  it("remembers seen VODs newest first, without duplicates and capped", () => {
    trackChannel(channel("user_001"));
    markVodsSeen("user_001", ["3", "2", "1"]);
    expect(readTrackedChannels()[0].seen_vod_ids).toEqual(["3", "2", "1"]);
    markVodsSeen("user_001", ["4", "3"]);
    expect(readTrackedChannels()[0].seen_vod_ids).toEqual(["4", "3", "2", "1"]);

    const many = Array.from({ length: MAX_SEEN_VODS + 10 }, (_, i) => `v${i}`);
    markVodsSeen("user_001", many);
    expect(readTrackedChannels()[0].seen_vod_ids).toHaveLength(MAX_SEEN_VODS);
    expect(readTrackedChannels()[0].seen_vod_ids?.[0]).toBe("v0");

    // Untracked channels are ignored.
    markVodsSeen("other", ["9"]);
    expect(readTrackedChannels()).toHaveLength(1);
  });

  it("keeps the stored order when every VOD is already remembered", () => {
    trackChannel(channel("user_001"));
    markVodsSeen("user_001", ["3", "2", "1"]);
    const before = readTrackedChannels();
    markVodsSeen("user_001", ["2", "1"]);
    expect(readTrackedChannels()).toBe(before);
    expect(readTrackedChannels()[0].seen_vod_ids).toEqual(["3", "2", "1"]);
  });

  it("keeps this tab's before-the-visit set while VODs are marked seen", () => {
    trackChannel(channel("user_001"));
    // Never listed: nothing is new on the first visit.
    expect(visitBaseline("user_001")).toBeNull();

    window.sessionStorage.clear();
    markVodsSeen("user_001", ["2", "1"]);
    expect([...(visitBaseline("USER_001") ?? [])]).toEqual(["2", "1"]);
    // Seeing more later in this tab (opening a VOD and coming back) keeps the set.
    markVodsSeen("user_001", ["3"]);
    expect([...(visitBaseline("user_001") ?? [])]).toEqual(["2", "1"]);
    // A new tab starts from what's stored.
    window.sessionStorage.clear();
    expect([...(visitBaseline("user_001") ?? [])]).toEqual(["3", "2", "1"]);
  });

  it("forgets an untracked channel's baseline, so tracking it again starts fresh", () => {
    trackChannel(channel("user_001"));
    visitBaseline("user_001");
    untrackChannel("user_001");
    expect(window.sessionStorage.getItem(VISIT_BASELINE_KEY)).toBe("{}");
  });

  it("starts this visit's baseline from a channel's first listing", () => {
    // Tracked in this tab: never listed, so no baseline yet.
    trackChannel(channel("user_001"));
    expect(visitBaseline("user_001")).toBeNull();
    startVisitBaseline("user_001", ["2", "1"]);
    expect([...(visitBaseline("user_001") ?? [])]).toEqual(["2", "1"]);
    // A baseline that's set stays for the rest of the visit.
    startVisitBaseline("user_001", ["3", "2", "1"]);
    expect([...(visitBaseline("user_001") ?? [])]).toEqual(["2", "1"]);
  });

  it("links to a channel with the flag that asks to track it", () => {
    expect(trackChannelHref("user_001")).toBe(
      "/channels?channel=user_001&track=1",
    );
    expect(trackChannelHref("a b")).toBe("/channels?channel=a%20b&track=1");
  });

  it("ignores broken per-tab records", () => {
    window.sessionStorage.setItem(VISIT_BASELINE_KEY, '["x"]');
    trackChannel(channel("user_001"));
    markVodsSeen("user_001", ["1"]);
    expect([...(visitBaseline("user_001") ?? [])]).toEqual(["1"]);
  });

  it("marks an empty first listing as a visit", () => {
    trackChannel(channel("user_001"));
    markVodsSeen("user_001", []);
    expect(readTrackedChannels()[0].seen_vod_ids).toEqual([]);
  });

  it("calls a VOD new only when an earlier visit didn't list it", () => {
    expect(isNewVod(null, "1")).toBe(false);
    expect(isNewVod(new Set(["1"]), "1")).toBe(false);
    expect(isNewVod(new Set(["1"]), "2")).toBe(true);
  });

  it("notifies subscribers on changes and on other tabs' writes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTrackedChannels(listener);
    trackChannel(channel("user_001"));
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new StorageEvent("storage", { key: TRACKED_CHANNELS_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    untrackChannel("user_001");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("reads what another tab wrote", () => {
    trackChannel(channel("user_001"));
    window.localStorage.setItem(
      TRACKED_CHANNELS_KEY,
      JSON.stringify([
        {
          login: "other",
          display_name: "Other",
          profile_image_url: null,
          added_at: "",
          seen_vod_ids: null,
        },
      ]),
    );
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "other",
    ]);
  });

  it("keeps a YouTube channel by its ID, apart from a Twitch login", () => {
    const youtube = {
      platform: "youtube" as const,
      broadcaster_id: "UCMockVideos000000000000",
      login: "samename",
      display_name: "Same Name",
      profile_image_url: null,
    };
    const key = "yt:UCMockVideos000000000000";
    trackChannel(channel("samename"));
    expect(trackChannel(youtube)).toBe("added");
    expect(trackChannel({ ...youtube, login: "newhandle" })).toBe("updated");
    markVodsSeen(key, ["yt-MockVideo01"]);
    updateChannelInfo({ ...youtube, display_name: "New Name" });
    expect(
      readTrackedChannels().map((entry) => [
        entry.login,
        entry.display_name,
        entry.seen_vod_ids,
      ]),
    ).toEqual([
      ["samename", "samename", null],
      [key, "New Name", ["yt-MockVideo01"]],
    ]);
    // Read back from storage with the ID's case kept.
    expect(parseTrackedChannels(JSON.stringify(stored()))[1].login).toBe(key);
    untrackChannel(key);
    expect(readTrackedChannels().map((entry) => entry.login)).toEqual([
      "samename",
    ]);
  });

  it("drops broken, duplicate and extra entries when parsing", () => {
    expect(parseTrackedChannels(null)).toEqual([]);
    expect(parseTrackedChannels("not json")).toEqual([]);
    expect(parseTrackedChannels('{"login":"x"}')).toEqual([]);

    const raw = JSON.stringify([
      { login: "Good_One", display_name: "", seen_vod_ids: ["1", 2, ""] },
      { login: "good_one" },
      { login: "bad login!" },
      { display_name: "no login" },
      null,
      ...Array.from({ length: 20 }, (_, i) => ({ login: `extra_${i}` })),
    ]);
    const parsed = parseTrackedChannels(raw);
    expect(parsed).toHaveLength(MAX_TRACKED_CHANNELS);
    expect(parsed[0]).toEqual({
      login: "good_one",
      display_name: "good_one",
      profile_image_url: null,
      added_at: "",
      seen_vod_ids: ["1"],
      auto_process: null,
    });
    expect(parsed[1].login).toBe("extra_0");
  });

  it("keeps a valid auto-process switch and drops a broken one", () => {
    const parsed = parseTrackedChannels(
      JSON.stringify([
        {
          login: "on",
          auto_process: {
            since: "2026-11-28T12:00:00Z",
            after: "2026-11-27T18:00:00Z",
          },
        },
        { login: "no_after", auto_process: { since: "2026-11-28T12:00:00Z" } },
        {
          login: "no_vods",
          auto_process: { since: "2026-11-28T12:00:00Z", after: null },
        },
        {
          login: "bad_after",
          auto_process: { since: "2026-11-28T12:00:00Z", after: "junk" },
        },
        { login: "broken", auto_process: { since: "not a date" } },
        { login: "off", auto_process: null },
      ]),
    );
    expect(parsed.map((entry) => entry.auto_process)).toEqual([
      { since: "2026-11-28T12:00:00Z", after: "2026-11-27T18:00:00Z" },
      // A damaged or missing `after` falls back to when it went on: never "everything".
      { since: "2026-11-28T12:00:00Z", after: "2026-11-28T12:00:00Z" },
      // Only an explicit null means the channel had no VODs then.
      { since: "2026-11-28T12:00:00Z", after: null },
      { since: "2026-11-28T12:00:00Z", after: "2026-11-28T12:00:00Z" },
      null,
      null,
    ]);
  });
});

describe("auto-process switch", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("turns on with the newest listed VOD and off again", () => {
    trackChannel(channel("user_001"));
    const now = new Date("2026-11-30T09:00:00Z");
    setAutoProcess("User_001", true, "2026-11-29T18:00:00Z", now);
    expect(readTrackedChannels()[0].auto_process).toEqual({
      since: "2026-11-30T09:00:00.000Z",
      after: "2026-11-29T18:00:00Z",
    });
    // Turning it on again keeps when it first went on.
    setAutoProcess("user_001", true, "2026-11-30T08:00:00Z");
    expect(readTrackedChannels()[0].auto_process?.after).toBe(
      "2026-11-29T18:00:00Z",
    );
    setAutoProcess("user_001", false);
    expect(readTrackedChannels()[0].auto_process).toBeNull();
    // A broken newest VOD time falls back to now.
    setAutoProcess("user_001", true, "junk", now);
    expect(readTrackedChannels()[0].auto_process?.after).toBe(
      "2026-11-30T09:00:00.000Z",
    );
    setAutoProcess("user_001", false);
    // An untracked channel has no switch.
    setAutoProcess("other", true);
    expect(readTrackedChannels()).toHaveLength(1);
  });

  it("queues only VODs created after the newest one listed when it went on", () => {
    const auto = {
      since: "2026-11-30T09:00:00Z",
      after: "2026-11-29T18:00:00Z",
    };
    expect(isAutoProcessVod(null, { created_at: "2026-12-01T00:00:00Z" })).toBe(
      false,
    );
    expect(isAutoProcessVod(auto, { created_at: "2026-11-29T18:00:00Z" })).toBe(
      false,
    );
    expect(isAutoProcessVod(auto, { created_at: "2026-11-20T18:00:00Z" })).toBe(
      false,
    );
    // A stream that was live when the switch went on (created before `since`) counts once it ends.
    expect(isAutoProcessVod(auto, { created_at: "2026-11-30T07:00:00Z" })).toBe(
      true,
    );
    expect(isAutoProcessVod(auto, { created_at: "not a date" })).toBe(false);
    // A channel with no VODs then: every VOD that appears is new.
    expect(
      isAutoProcessVod(
        { since: auto.since, after: null },
        { created_at: "2026-11-01T00:00:00Z" },
      ),
    ).toBe(true);
  });
});
