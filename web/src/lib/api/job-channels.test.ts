import { describe, expect, it } from "vitest";

import {
  channelFilter,
  channelKey,
  jobChannels,
  matchesChannel,
  NO_CHANNEL,
} from "@/lib/api/job-channels";
import type { JobSummary } from "@/lib/api/types";

function job(overrides: Partial<JobSummary>): JobSummary {
  return {
    job_id: "job_1",
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    title: null,
    broadcaster_id: null,
    broadcaster_display_name: null,
    duration_s: null,
    thumbnail_url: null,
    candidate_count: null,
    result_available: true,
    export_count: 0,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: [],
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: "2026-11-26T15:00:00Z",
    started_at: null,
    updated_at: "2026-11-26T15:00:00Z",
    finished_at: null,
    broadcaster_login: null,
    profile_image_url: null,
    ...overrides,
  };
}

const twitch = job({
  job_id: "a3",
  broadcaster_id: "111",
  broadcaster_login: "alpha",
  broadcaster_display_name: "Alpha Renamed",
  profile_image_url: "https://example.test/alpha.png",
  created_at: "2026-11-26T15:05:00Z",
});
const youtube = job({
  job_id: "yt",
  video_id: "yt-AbCdEfGhIjK",
  broadcaster_id: "UCabcdefghijklmnopqrstuv",
  broadcaster_login: "alpha",
  broadcaster_display_name: "Alpha on YouTube",
  created_at: "2026-11-26T15:04:00Z",
});
const loginOnly = job({
  job_id: "a2",
  broadcaster_login: "Alpha",
  created_at: "2026-11-26T15:03:00Z",
});
const unknown = job({ job_id: "u1", created_at: "2026-11-26T15:02:00Z" });
const beta = job({
  job_id: "b1",
  broadcaster_id: "222",
  broadcaster_login: "beta",
  broadcaster_display_name: "Beta",
  created_at: "2026-11-26T15:01:00Z",
});
const olderTwitch = job({
  job_id: "a1",
  broadcaster_id: "111",
  broadcaster_login: "alpha",
  broadcaster_display_name: "Alpha",
  created_at: "2026-11-26T15:00:00Z",
});

describe("channel keys and the channel filter (§ 3.7, #283)", () => {
  it("keeps a YouTube channel apart from a Twitch login with the same name", () => {
    expect(channelKey(twitch)).toBe("111");
    expect(channelKey(loginOnly)).toBe("Alpha");
    expect(channelKey(youtube)).toBe("yt:UCabcdefghijklmnopqrstuv");
    expect(channelKey(unknown)).toBe(NO_CHANNEL);

    expect(matchesChannel(twitch, "ALPHA")).toBe(true);
    expect(matchesChannel(twitch, "111")).toBe(true);
    expect(matchesChannel(loginOnly, "alpha")).toBe(true);
    expect(matchesChannel(youtube, "alpha")).toBe(false);
    expect(matchesChannel(youtube, "UCabcdefghijklmnopqrstuv")).toBe(false);
    expect(matchesChannel(youtube, "yt:UCabcdefghijklmnopqrstuv")).toBe(true);
    expect(matchesChannel(twitch, "yt:UCabcdefghijklmnopqrstuv")).toBe(false);
    expect(matchesChannel(unknown, NO_CHANNEL)).toBe(true);
    expect(matchesChannel(twitch, NO_CHANNEL)).toBe(false);
  });

  it("lists channels like the server: newest first, unknown last, login-only rows joined", () => {
    const rows = [twitch, youtube, loginOnly, unknown, beta, olderTwitch];
    const { items, total } = jobChannels(rows, 2);
    expect(total).toBe(6);
    expect(
      items.map((item) => [
        item.key,
        item.channel,
        item.broadcaster_display_name,
        item.vod_count,
        item.jobs.map((row) => row.job_id),
      ]),
    ).toEqual([
      ["111", "alpha", "Alpha Renamed", 3, ["a3", "a2"]],
      [
        "yt:UCabcdefghijklmnopqrstuv",
        "yt:UCabcdefghijklmnopqrstuv",
        "Alpha on YouTube",
        1,
        ["yt"],
      ],
      ["222", "beta", "Beta", 1, ["b1"]],
      [NO_CHANNEL, NO_CHANNEL, null, 1, ["u1"]],
    ]);
    expect(items[0]).toMatchObject({
      broadcaster_id: "111",
      broadcaster_login: "alpha",
      profile_image_url: "https://example.test/alpha.png",
      latest_created_at: "2026-11-26T15:05:00Z",
    });
    // Every channel's value lists exactly its rows.
    for (const item of items) {
      expect(
        rows.filter((row) => matchesChannel(row, item.channel)),
      ).toHaveLength(item.vod_count);
    }
    expect(
      jobChannels(rows, 0).items.every((item) => item.jobs.length === 0),
    ).toBe(true);
  });

  it("filters a renamed channel's older and ID-only rows with it, as it counts them", () => {
    // Newest first.
    const rows = [
      job({ job_id: "n1", broadcaster_id: "777", broadcaster_login: "none" }),
      job({
        job_id: "new",
        broadcaster_id: "555",
        broadcaster_login: "newname",
      }),
      job({ job_id: "lo", broadcaster_login: "oldname" }),
      job({ job_id: "id", broadcaster_id: "555" }),
      job({
        job_id: "old",
        broadcaster_id: "555",
        broadcaster_login: "oldname",
      }),
    ];
    const ids = (value: string) =>
      rows.filter(channelFilter(rows, value)).map((row) => row.job_id);
    for (const value of ["newname", "OLDNAME", "555"]) {
      expect(ids(value)).toEqual(["new", "lo", "id", "old"]);
    }
    expect(ids(NO_CHANNEL)).toEqual([]);
    expect(ids("777")).toEqual(["n1"]);

    const { items } = jobChannels(rows, 0);
    // A login "none" doesn't name the unknown channel: that channel's value is its ID.
    expect(
      items.map((item) => [item.key, item.channel, item.vod_count]),
    ).toEqual([
      ["777", "777", 1],
      ["555", "newname", 4],
    ]);
    for (const item of items) {
      expect(ids(item.channel)).toHaveLength(item.vod_count);
    }
  });

  it("lists a reused Twitch login as only its newest account", () => {
    // Newest first: Twitch gave the login "foo" to a new account (222) after 111.
    const rows = [
      job({ job_id: "new2", broadcaster_id: "222", broadcaster_login: "foo" }),
      job({
        job_id: "old2",
        broadcaster_id: "111",
        broadcaster_login: "foo",
        created_at: "2026-11-26T14:59:00Z",
      }),
      job({ job_id: "new1", broadcaster_id: "222", broadcaster_login: "foo" }),
      job({
        job_id: "old1",
        broadcaster_id: "111",
        broadcaster_login: "foo",
        created_at: "2026-11-26T14:58:00Z",
      }),
    ];
    const ids = (value: string) =>
      rows.filter(channelFilter(rows, value)).map((row) => row.job_id);
    expect(ids("foo")).toEqual(["new2", "new1"]);
    expect(ids("FOO")).toEqual(["new2", "new1"]);
    expect(ids("111")).toEqual(["old2", "old1"]);
    expect(ids("222")).toEqual(["new2", "new1"]);

    const { items } = jobChannels(rows, 0);
    expect(items.map((item) => [item.key, item.vod_count])).toEqual([
      ["222", 2],
      ["111", 2],
    ]);
  });

  it("keeps a login-only job named none apart from the unknown channel", () => {
    const noneLogin = job({ job_id: "lo", broadcaster_login: "none" });
    const rows = [noneLogin, unknown];
    expect(channelKey(noneLogin)).toBe("login:none");
    expect(matchesChannel(noneLogin, "login:none")).toBe(true);
    expect(matchesChannel(noneLogin, NO_CHANNEL)).toBe(false);

    const ids = (value: string) =>
      rows.filter(channelFilter(rows, value)).map((row) => row.job_id);
    expect(ids(NO_CHANNEL)).toEqual(["u1"]);
    expect(ids("login:none")).toEqual(["lo"]);

    const { items } = jobChannels(rows, 0);
    expect(
      items.map((item) => [item.key, item.channel, item.vod_count]),
    ).toEqual([
      ["login:none", "login:none", 1],
      [NO_CHANNEL, NO_CHANNEL, 1],
    ]);
  });
});
