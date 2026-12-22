// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApiClient } from "@/lib/api/client";
import {
  JOBS_CHANGED_EVENT,
  notifyJobsChanged,
  onJobsChanged,
  withJobEvents,
} from "./events";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("job change events with unusual clients and environments", () => {
  it("binds methods to the target and preserves non-function values", async () => {
    const base = {
      value: 42,
      getValue(this: { value: number }) {
        return this.value;
      },
      createJob: vi.fn().mockResolvedValue({ job: { job_id: "a" } }),
    } as unknown as ApiClient & { value: number; getValue: () => number };
    const client = withJobEvents(base);
    const extra = client as unknown as {
      value: number;
      getValue: () => number;
    };
    expect(extra.value).toBe(42);
    expect(extra.getValue()).toBe(42);
    await client.createJob({ vod: "1" });
    expect(base.createJob).toHaveBeenCalledWith({ vod: "1" });
  });

  it("stays quiet on synchronous throws and leaves other mutations alone", async () => {
    const listener = vi.fn();
    const stop = onJobsChanged(listener);
    const client = withJobEvents({
      createJob: () => {
        throw new Error("sync boom");
      },
      getJob: vi.fn().mockResolvedValue({ job_id: "a" }),
    } as unknown as ApiClient);
    await expect(client.createJob({ vod: "1" })).rejects.toThrow("sync boom");
    await client.getJob("a");
    expect(listener).not.toHaveBeenCalled();
    stop();
  });

  it("supports several listeners and unsubscribes each independently", () => {
    const a = vi.fn();
    const b = vi.fn();
    const stopA = onJobsChanged(a);
    const stopB = onJobsChanged(b);
    notifyJobsChanged();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    stopA();
    notifyJobsChanged();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    stopB();
    expect(JOBS_CHANGED_EVENT).toBe("autoclipper:jobs-changed");
  });

  it("does nothing without a window", () => {
    vi.stubGlobal("window", undefined);
    expect(() => notifyJobsChanged()).not.toThrow();
    const stop = onJobsChanged(() => {});
    expect(() => stop()).not.toThrow();
  });
});
