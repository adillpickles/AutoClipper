// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ChannelVod,
  ChannelVodsResponse,
  CreateJobRequest,
  Job,
  JobSummary,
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
    getProfiles: vi.fn(async () => {
      throw new Error("offline");
    }),
    getHealth: vi.fn(async () => {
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

  function ledgerWith(jobId: string | null, at: number, attempts = 1) {
    return {
      v1: {
        job_id: jobId,
        channel: "c",
        by: "auto" as const,
        at: new Date(at).toISOString(),
        attempts,
      },
    };
  }

  it("tries a failed job again later when the failure may pass", () => {
    const failed = (
      code: string,
      details: Record<string, unknown> | null = null,
    ) =>
      new Map([
        [
          "job_1",
          summary("job_1", {
            state: "failed",
            error: { code, message: "", details },
          }),
        ],
      ]);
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

  it("skips a claim in flight and asks again for a job the server lost", () => {
    expect(
      mayAutoQueue("v1", ledgerWith(null, NOW - 1000), new Map(), NOW),
    ).toBe(false);
    expect(mayAutoQueue("v1", ledgerWith("job_1", NOW), new Map(), NOW)).toBe(
      true,
    );
    expect(mayAutoQueue("v1", {}, new Map(), NOW)).toBe(true);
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
