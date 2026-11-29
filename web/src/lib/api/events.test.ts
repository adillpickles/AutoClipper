// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApiClient } from "@/lib/api/client";
import {
  JOBS_CHANGED_EVENT,
  onJobsChanged,
  withJobEvents,
} from "@/lib/api/events";

describe("withJobEvents", () => {
  const listener = vi.fn();
  let stop = () => {};

  afterEach(() => {
    stop();
    listener.mockClear();
  });

  it("announces created, re-analyzed and deleted jobs, and nothing else", async () => {
    stop = onJobsChanged(listener);
    const base = {
      createJob: vi.fn().mockResolvedValue({ job: { job_id: "a" } }),
      reanalyzeJob: vi.fn().mockResolvedValue({ job: { job_id: "b" } }),
      deleteJob: vi.fn().mockResolvedValue({ deleted: true }),
      getHealth: vi.fn().mockResolvedValue({ status: "ok" }),
      resolveUrl: (url: string) => `x${url}`,
    } as unknown as ApiClient;
    const client = withJobEvents(base);

    await client.getHealth();
    expect(client.resolveUrl("/a")).toBe("x/a");
    expect(listener).not.toHaveBeenCalled();

    expect(
      await client.createJob({ vod: "1" } as Parameters<
        ApiClient["createJob"]
      >[0]),
    ).toEqual({ job: { job_id: "a" } });
    await client.reanalyzeJob("a");
    await client.deleteJob("a");
    expect(listener).toHaveBeenCalledTimes(3);
    expect(base.createJob).toHaveBeenCalledWith({ vod: "1" });
  });

  it("stays quiet when the call fails", async () => {
    stop = onJobsChanged(listener);
    const client = withJobEvents({
      createJob: vi.fn().mockRejectedValue(new Error("offline")),
    } as unknown as ApiClient);
    await expect(
      client.createJob({} as Parameters<ApiClient["createJob"]>[0]),
    ).rejects.toThrow("offline");
    expect(listener).not.toHaveBeenCalled();
  });

  it("fires on window under a stable name", () => {
    expect(JOBS_CHANGED_EVENT).toBe("autoclipper:jobs-changed");
  });
});
