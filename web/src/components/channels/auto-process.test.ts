// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ChannelVod,
  ChannelVodsResponse,
  CreateJobRequest,
  Health,
  Job,
  JobSummary,
  ProfileSettings,
} from "@/lib/api/types";
import {
  readTrackedChannels,
  setAutoProcess,
  trackChannel,
  untrackChannel,
} from "@/lib/tracked-channels";

import {
  AUTO_CHECK_MS,
  AUTO_LEASE_KEY,
  AUTO_MAX_ATTEMPTS,
  AUTO_MAX_PER_CHANNEL,
  AUTO_MAX_WAITING,
  AUTO_RETRY_AFTER_MS,
  autoCheckDue,
  mayAutoQueue,
  runAutoCheck,
  runAutoCheckIfDue,
  withAutoLock,
  type AutoClient,
} from "./auto-process";
import {
  claimVod,
  QUEUE_LEDGER_KEY,
  readLedger,
  resetLedgerCache,
  settleVod,
} from "./queue-ledger";

const SWITCHED_ON = "2026-11-30T09:00:00Z";
const NEWEST_THEN = "2026-11-29T18:00:00Z";
const NOW = Date.parse("2026-11-30T12:00:00Z");

function vod(id: string, created: string, extra: Partial<ChannelVod> = {}) {
  return {
    video_id: id,
    title: `Stream ${id}`,
    created_at: created,
    duration_s: 3600,
    thumbnail_url: null,
    url: `https://www.twitch.tv/videos/${id}`,
    view_count: 1,
    analyzed: false,
    last_job_id: null,
    active_job_id: null,
    ...extra,
  } satisfies ChannelVod;
}

function summary(jobId: string, overrides: Partial<JobSummary> = {}) {
  return {
    job_id: jobId,
    video_id: jobId.replace("job_", ""),
    state: "queued",
    error: null,
    ...overrides,
  } as JobSummary;
}

function makeClient(
  listings: Record<string, ChannelVod[]>,
  statuses: JobSummary[] = [],
) {
  const createJob = vi.fn(async (request: CreateJobRequest) => {
    const id = request.vod.slice(request.vod.lastIndexOf("/") + 1);
    return {
      job: { job_id: `job_${id}`, state: "queued", progress: null } as Job,
      created: true,
    };
  });
  const client = {
    getChannelVods: vi.fn(
      async (login: string): Promise<ChannelVodsResponse> => ({
        channel: {
          broadcaster_id: `b_${login}`,
          login,
          display_name: login,
          profile_image_url: null,
        },
        vods: listings[login] ?? [],
        truncated: false,
      }),
    ),
    getJobStatuses: vi.fn(async (ids: string[]) =>
      statuses.filter((job) => ids.includes(job.job_id)),
    ),
    createJob,
    getProfiles: vi.fn(async (): Promise<ProfileSettings> => {
      throw new Error("offline");
    }),
    getHealth: vi.fn(async (): Promise<Health> => {
      throw new Error("offline");
    }),
  };
  return client as typeof client & AutoClient;
}

function track(login: string, on = true) {
  trackChannel({ login, display_name: login, profile_image_url: null });
  if (on) setAutoProcess(login, true, NEWEST_THEN, new Date(SWITCHED_ON));
}

function queuedIds(client: ReturnType<typeof makeClient>): string[] {
  return client.createJob.mock.calls.map(([request]) =>
    request.vod.slice(request.vod.lastIndexOf("/") + 1),
  );
}

describe("runAutoCheck", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  it("asks nothing while no channel has the switch on", async () => {
    track("user_001", false);
    const client = makeClient({});
    expect(await runAutoCheck({ client, now: () => NOW })).toEqual([]);
    expect(client.getChannelVods).not.toHaveBeenCalled();
  });

  it("queues only new VODs that aren't processed or in progress, newest first", async () => {
    track("user_001");
    const client = makeClient({
      user_001: [
        vod("new_b", "2026-11-30T11:00:00Z"),
        // Live when the switch went on, ended since: new.
        vod("new_a", "2026-11-30T07:00:00Z"),
        vod("done", "2026-11-30T10:00:00Z", { analyzed: true }),
        vod("running", "2026-11-30T10:30:00Z", { active_job_id: "job_r" }),
        vod("old", NEWEST_THEN),
        vod("older", "2026-11-20T18:00:00Z"),
      ],
    });
    const queued = await runAutoCheck({ client, now: () => NOW });
    expect(queuedIds(client)).toEqual(["new_b", "new_a"]);
    expect(queued).toEqual([{ channel: readTrackedChannels()[0], count: 2 }]);
    expect(readLedger().new_b).toMatchObject({
      job_id: "job_new_b",
      by: "auto",
      attempts: 1,
    });
  });

  it("queues with the default profile's caption colours when the server renders them", async () => {
    track("user_001");
    const client = makeClient({
      user_001: [vod("v1", "2026-11-30T11:00:00Z")],
    });
    client.getProfiles.mockResolvedValue({
      default_profile_id: "clips",
      profiles: [
        {
          profile_id: "clips",
          name: "Clips",
          builtin: true,
          outputs: { clips: true, highlights: false },
          layout: null,
          caption_style: null,
          captions: true,
          clip_length: "auto",
          caption_options: {
            text_color: "#ffffff",
            stroke_color: "#000000",
            highlight_color: null,
            placement: "center",
          },
        },
      ],
    });
    client.getHealth.mockResolvedValue({
      status: "ok",
      schema_version: "1.2",
      job_runner: "mock",
      captions_available: true,
      caption_options: true,
    });
    await runAutoCheck({ client, now: () => NOW });
    expect(client.createJob.mock.calls[0][0]).toMatchObject({
      vod: "https://www.twitch.tv/videos/v1",
      caption_options: {
        text_color: "#FFFFFF",
        stroke_color: "#000000",
        highlight_color: null,
        placement: "center",
      },
    });
    // Recorded like any other job.
    expect(readLedger().v1).toMatchObject({ job_id: "job_v1", by: "auto" });
  });

  it("queues a few per channel and stops at the waiting limit", async () => {
    const many = (prefix: string) =>
      Array.from({ length: 6 }, (_, i) =>
        vod(`${prefix}${i}`, `2026-11-30T1${i}:00:00Z`),
      );
    track("a");
    track("b");
    const client = makeClient({ a: many("a"), b: many("b") });
    await runAutoCheck({ client, now: () => NOW });
    const ids = queuedIds(client);
    expect(ids.filter((id) => id.startsWith("a"))).toHaveLength(
      AUTO_MAX_PER_CHANNEL,
    );
    expect(ids).toHaveLength(AUTO_MAX_WAITING);
  });

  it("never queues a VOD twice across checks", async () => {
    track("user_001");
    const listing = { user_001: [vod("v1", "2026-11-30T11:00:00Z")] };
    const first = makeClient(listing);
    await runAutoCheck({ client: first, now: () => NOW });
    expect(queuedIds(first)).toEqual(["v1"]);

    // The next check: the listing hasn't caught up yet, the job is queued.
    const second = makeClient(listing, [summary("job_v1")]);
    await runAutoCheck({ client: second, now: () => NOW + AUTO_CHECK_MS });
    expect(second.createJob).not.toHaveBeenCalled();

    // Done since: still not again.
    const third = makeClient(listing, [summary("job_v1", { state: "done" })]);
    await runAutoCheck({ client: third, now: () => NOW + 2 * AUTO_CHECK_MS });
    expect(third.createJob).not.toHaveBeenCalled();
  });

  it("never queues again a VOD whose job was deleted", async () => {
    track("user_001");
    const listing = { user_001: [vod("v1", "2026-11-30T11:00:00Z")] };
    const first = makeClient(listing);
    await runAutoCheck({ client: first, now: () => NOW });
    expect(queuedIds(first)).toEqual(["v1"]);

    // Done…
    const done = makeClient(listing, [summary("job_v1", { state: "done" })]);
    await runAutoCheck({ client: done, now: () => NOW + AUTO_CHECK_MS });
    expect(done.createJob).not.toHaveBeenCalled();

    // …then deleted in the Library: the listing says it isn't analyzed, and the status call
    // leaves the job out. Not even much later.
    const deleted = makeClient(listing, []);
    for (const later of [AUTO_CHECK_MS * 2, AUTO_RETRY_AFTER_MS * 10]) {
      await runAutoCheck({ client: deleted, now: () => NOW + later });
    }
    expect(deleted.createJob).not.toHaveBeenCalled();
  });

  it("keeps counting a VOD whose request keeps failing, and waits between tries", async () => {
    track("user_001");
    const listing = { user_001: [vod("v1", "2026-11-30T11:00:00Z")] };
    const client = makeClient(listing);
    client.createJob.mockRejectedValue(new TypeError("Failed to fetch"));
    let at = NOW;
    await runAutoCheck({ client, now: () => at });
    expect(client.createJob).toHaveBeenCalledTimes(1);
    expect(readLedger().v1).toMatchObject({ attempts: 1, pending: false });

    // The next check, five minutes on: too soon.
    at += AUTO_CHECK_MS;
    await runAutoCheck({ client, now: () => at });
    expect(client.createJob).toHaveBeenCalledTimes(1);

    // Every half hour after a failure, at most three tries in all.
    for (let i = 0; i < 5; i += 1) {
      at += AUTO_RETRY_AFTER_MS;
      await runAutoCheck({ client, now: () => at });
    }
    expect(client.createJob).toHaveBeenCalledTimes(AUTO_MAX_ATTEMPTS);
    expect(readLedger().v1.attempts).toBe(AUTO_MAX_ATTEMPTS);
  });

  it("queues nothing when this browser can't save its queue", async () => {
    track("user_001");
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.startsWith(QUEUE_LEDGER_KEY)) {
        throw new DOMException("Full", "QuotaExceededError");
      }
      setItem.call(this, key, value);
    });
    resetLedgerCache();
    const client = makeClient({
      user_001: [vod("v1", "2026-11-30T11:00:00Z")],
    });
    expect(await runAutoCheck({ client, now: () => NOW })).toEqual([]);
    expect(client.createJob).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("waits for statuses before deciding", async () => {
    track("user_001");
    claimVod("v1", "user_001", "auto", new Date(NOW - AUTO_CHECK_MS));
    settleVod("v1", "job_v1");
    const client = makeClient({
      user_001: [vod("v1", "2026-11-30T11:00:00Z")],
    });
    client.getJobStatuses.mockRejectedValue(new Error("offline"));
    await runAutoCheck({ client, now: () => NOW });
    expect(client.createJob).not.toHaveBeenCalled();
  });

  it("stops when the switch goes off or the channel goes mid-check", async () => {
    track("a");
    track("b");
    const client = makeClient({
      a: [vod("a1", "2026-11-30T11:00:00Z")],
      b: [vod("b1", "2026-11-30T11:00:00Z")],
    });
    client.getChannelVods.mockImplementation(async (login: string) => {
      // While listing, both channels are switched off from another tab.
      setAutoProcess("a", false);
      untrackChannel("b");
      return {
        channel: {
          broadcaster_id: login,
          login,
          display_name: login,
          profile_image_url: null,
        },
        vods: [vod(`${login}1`, "2026-11-30T11:00:00Z")],
        truncated: false,
      };
    });
    await runAutoCheck({ client, now: () => NOW });
    expect(client.createJob).not.toHaveBeenCalled();
  });

  it("queues nothing once the tab is going away", async () => {
    track("user_001");
    const client = makeClient({
      user_001: [vod("v1", "2026-11-30T11:00:00Z")],
    });
    await runAutoCheck({ client, now: () => NOW, isAlive: () => false });
    expect(client.createJob).not.toHaveBeenCalled();
  });
});

describe("mayAutoQueue", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  function ledgerWith(
    jobId: string | null,
    at: number,
    attempts = 1,
    pending = false,
  ) {
    return {
      v1: {
        job_id: jobId,
        pending,
        channel: "c",
        by: "auto" as const,
        at: new Date(at).toISOString(),
        attempts,
      },
    };
  }

  const failed = (
    code: string,
    details: Record<string, unknown> | null = null,
    finishedAt: number | null = null,
  ) =>
    new Map([
      [
        "job_1",
        summary("job_1", {
          state: "failed",
          error: { code, message: "", details },
          finished_at:
            finishedAt === null ? null : new Date(finishedAt).toISOString(),
        }),
      ],
    ]);

  it("tries a failed job again later when the failure may pass", () => {
    const early = ledgerWith("job_1", NOW - 60_000);
    const late = ledgerWith("job_1", NOW - AUTO_RETRY_AFTER_MS);
    expect(mayAutoQueue("v1", early, failed("upstream_unavailable"), NOW)).toBe(
      false,
    );
    expect(mayAutoQueue("v1", late, failed("upstream_unavailable"), NOW)).toBe(
      true,
    );
    expect(
      mayAutoQueue(
        "v1",
        late,
        failed("vod_unsupported", { reason: "live" }),
        NOW,
      ),
    ).toBe(true);
    // Trying again won't help.
    expect(mayAutoQueue("v1", late, failed("vod_unavailable"), NOW)).toBe(
      false,
    );
    expect(
      mayAutoQueue(
        "v1",
        ledgerWith("job_1", NOW - AUTO_RETRY_AFTER_MS, AUTO_MAX_ATTEMPTS),
        failed("upstream_unavailable"),
        NOW,
      ),
    ).toBe(false);
  });

  it("waits from when the job failed, not from when it was queued", () => {
    // Queued three hours ago, ran for hours, failed five minutes ago.
    const queuedLongAgo = ledgerWith("job_1", NOW - 3 * 3_600_000);
    expect(
      mayAutoQueue(
        "v1",
        queuedLongAgo,
        failed("upstream_unavailable", null, NOW - 5 * 60_000),
        NOW,
      ),
    ).toBe(false);
    expect(
      mayAutoQueue(
        "v1",
        queuedLongAgo,
        failed("upstream_unavailable", null, NOW - AUTO_RETRY_AFTER_MS),
        NOW,
      ),
    ).toBe(true);
  });

  it("never brings back a VOD whose job is gone (deleted in the Library)", () => {
    // The status call leaves deleted jobs out (§ 3.7).
    expect(
      mayAutoQueue(
        "v1",
        ledgerWith("job_1", NOW - 10 * AUTO_RETRY_AFTER_MS),
        new Map(),
        NOW,
      ),
    ).toBe(false);
    expect(mayAutoQueue("v1", {}, new Map(), NOW)).toBe(true);
  });

  it("skips a claim in flight, unless its time is in the future (the clock moved back)", () => {
    expect(
      mayAutoQueue("v1", ledgerWith(null, NOW - 1000, 1, true), new Map(), NOW),
    ).toBe(false);
    expect(
      mayAutoQueue(
        "v1",
        ledgerWith(null, NOW + 3_600_000, 1, true),
        new Map(),
        NOW,
      ),
    ).toBe(true);
  });

  it("waits after a failed request and keeps counting the attempts", () => {
    expect(
      mayAutoQueue("v1", ledgerWith(null, NOW - 60_000), new Map(), NOW),
    ).toBe(false);
    expect(
      mayAutoQueue(
        "v1",
        ledgerWith(null, NOW - AUTO_RETRY_AFTER_MS),
        new Map(),
        NOW,
      ),
    ).toBe(true);
    expect(
      mayAutoQueue(
        "v1",
        ledgerWith(null, NOW - AUTO_RETRY_AFTER_MS, AUTO_MAX_ATTEMPTS),
        new Map(),
        NOW,
      ),
    ).toBe(false);
  });
});

describe("runAutoCheckIfDue", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  it("isn't held up by a last check in the future (the clock moved back)", () => {
    window.localStorage.setItem(
      "autoclipper.auto-process.last-check",
      String(NOW + 3_600_000),
    );
    expect(autoCheckDue(NOW)).toBe(true);
  });

  it("checks once per interval across tabs", async () => {
    track("user_001");
    const client = makeClient({});
    expect(autoCheckDue(NOW)).toBe(true);
    expect(await runAutoCheckIfDue({ client, now: () => NOW })).toEqual([]);
    expect(client.getChannelVods).toHaveBeenCalledTimes(1);
    // Another tab a minute later: not due.
    expect(
      await runAutoCheckIfDue({ client, now: () => NOW + 60_000 }),
    ).toBeNull();
    expect(client.getChannelVods).toHaveBeenCalledTimes(1);
    expect(
      await runAutoCheckIfDue({ client, now: () => NOW + AUTO_CHECK_MS }),
    ).toEqual([]);
    expect(client.getChannelVods).toHaveBeenCalledTimes(2);
  });

  it("does nothing without a channel that has the switch on", async () => {
    track("user_001", false);
    const client = makeClient({});
    expect(await runAutoCheckIfDue({ client, now: () => NOW })).toBeNull();
    expect(client.getChannelVods).not.toHaveBeenCalled();
  });

  it("lets one tab check at a time", async () => {
    window.localStorage.setItem(
      AUTO_LEASE_KEY,
      JSON.stringify({ owner: "other-tab", until: Date.now() + 60_000 }),
    );
    const task = vi.fn(async () => "ran");
    expect(await withAutoLock(task)).toBeNull();
    expect(task).not.toHaveBeenCalled();
    // An expired lease (its tab closed) doesn't block.
    window.localStorage.setItem(
      AUTO_LEASE_KEY,
      JSON.stringify({ owner: "other-tab", until: Date.now() - 1 }),
    );
    expect(await withAutoLock(task)).toBe("ran");
    expect(window.localStorage.getItem(AUTO_LEASE_KEY)).toBeNull();
  });
});
