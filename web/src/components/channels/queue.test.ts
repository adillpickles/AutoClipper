// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/client";
import type { ChannelVod, CreateJobRequest, Job } from "@/lib/api/types";

import { MAX_QUEUE_BATCH, queueVods, type QueueClient } from "./queue";
import { claimVod, readLedger, resetLedgerCache } from "./queue-ledger";

function vod(id: string): ChannelVod {
  return {
    video_id: id,
    title: `Stream ${id}`,
    created_at: "2026-11-20T18:00:00Z",
    duration_s: 3600,
    thumbnail_url: null,
    url: `https://www.twitch.tv/videos/${id}`,
    view_count: 1,
    analyzed: false,
    last_job_id: null,
    active_job_id: null,
  };
}

function jobFor(request: CreateJobRequest): Job {
  const id = request.vod.slice(request.vod.lastIndexOf("/") + 1);
  return { job_id: `job_${id}`, state: "queued", progress: null } as Job;
}

function client(
  createJob: (request: CreateJobRequest) => Promise<{
    job: Job;
    created: boolean;
  }>,
): QueueClient {
  return {
    createJob: vi.fn(createJob),
    getProfiles: vi.fn(),
    getHealth: vi.fn(),
  } as unknown as QueueClient;
}

const PROFILE = {
  options: { outputs: { clips: true, highlights: false } },
  dropped: [],
};

describe("queueVods", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  it("queues in order, records each job and reports it at once", async () => {
    const api = client(async (request) => ({
      job: jobFor(request),
      created: true,
    }));
    const onQueued = vi.fn();
    const outcome = await queueVods([vod("1"), vod("2"), vod("1")], {
      client: api,
      channel: "user_001",
      by: "manual",
      profile: PROFILE,
      onQueued,
    });
    expect(api.createJob).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.createJob).mock.calls[0][0]).toEqual({
      vod: "https://www.twitch.tv/videos/1",
      outputs: { clips: true, highlights: false },
    });
    expect(outcome.queued).toEqual({ "1": "job_1", "2": "job_2" });
    expect(onQueued.mock.calls.map(([id]) => id)).toEqual(["1", "2"]);
    expect(readLedger()["1"].job_id).toBe("job_1");
    expect(readLedger()["2"].by).toBe("manual");
  });

  it("skips a VOD another request is already queuing", async () => {
    claimVod("1", "user_001", "auto");
    const api = client(async (request) => ({
      job: jobFor(request),
      created: true,
    }));
    const outcome = await queueVods([vod("1"), vod("2")], {
      client: api,
      channel: "user_001",
      by: "manual",
      profile: PROFILE,
    });
    expect(outcome.skipped).toEqual(["1"]);
    expect(Object.keys(outcome.queued)).toEqual(["2"]);
  });

  it("sends at most one batch", async () => {
    const api = client(async (request) => ({
      job: jobFor(request),
      created: true,
    }));
    const vods = Array.from({ length: MAX_QUEUE_BATCH + 5 }, (_, i) =>
      vod(String(i)),
    );
    const outcome = await queueVods(vods, {
      client: api,
      channel: "c",
      by: "manual",
      profile: PROFILE,
    });
    expect(outcome.created).toHaveLength(MAX_QUEUE_BATCH);
  });

  it("stops when asked to", async () => {
    let left = 1;
    const api = client(async (request) => ({
      job: jobFor(request),
      created: true,
    }));
    const outcome = await queueVods([vod("1"), vod("2"), vod("3")], {
      client: api,
      channel: "c",
      by: "auto",
      profile: PROFILE,
      shouldContinue: () => left-- > 0,
    });
    expect(Object.keys(outcome.queued)).toEqual(["1"]);
  });

  it("leaves out the fields the server rejects and frees a VOD that failed", async () => {
    // A server that refuses the layout and the caption colours (one from before them).
    const api = client(async (request) => {
      if (request.layout || request.caption_options) {
        throw new ApiRequestError(422, {
          code: "invalid_request",
          message: "Invalid",
          details: {
            fields: [
              ...(request.layout ? ["body.layout"] : []),
              ...(request.caption_options
                ? ["body.caption_options.text_color"]
                : []),
            ],
          },
        });
      }
      if (request.vod.endsWith("/2")) {
        throw new ApiRequestError(503, {
          code: "upstream_unavailable",
          message: "Twitch is down.",
          details: null,
        });
      }
      return { job: jobFor(request), created: true };
    });
    const outcome = await queueVods([vod("1"), vod("2")], {
      client: api,
      channel: "c",
      by: "manual",
      profile: {
        options: {
          layout: "stacked",
          caption_options: {
            text_color: "#00FF00",
            stroke_color: null,
            highlight_color: null,
            placement: null,
          },
        },
        dropped: [],
      },
    });
    expect(outcome.dropped).toEqual(["layout", "caption_options"]);
    expect(outcome.queued).toEqual({ "1": "job_1" });
    expect(outcome.failed).toEqual(["2"]);
    expect(outcome.serverMessage).toBe("Twitch is down.");
    // Free to claim again, and not shown as having a job.
    expect(readLedger()["2"]).toMatchObject({ job_id: null, pending: false });
    // The second VOD went straight out without the rejected fields.
    const last = vi.mocked(api.createJob).mock.calls.at(-1)?.[0];
    expect(last).toEqual({ vod: "https://www.twitch.tv/videos/2" });
  });
});
