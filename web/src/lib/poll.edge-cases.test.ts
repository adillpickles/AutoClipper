// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createPollWaiter,
  FIRST_BACKOFF_MS,
  HIDDEN_POLL_INTERVAL_MS,
  MAX_BACKOFF_MS,
  preparingPollDelay,
  schedulePoll,
  waitForPoll,
} from "./poll";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("poll scheduling edge cases", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility("visible");
  });

  afterEach(() => {
    vi.useRealTimers();
    setVisibility("visible");
  });

  it("fires once for zero and negative visible delays, and clamps hidden ones", () => {
    const zero = vi.fn();
    schedulePoll(zero, 0);
    vi.advanceTimersByTime(1);
    expect(zero).toHaveBeenCalledTimes(1);

    const negative = vi.fn();
    schedulePoll(negative, -100);
    vi.advanceTimersByTime(1);
    expect(negative).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    const hidden = vi.fn();
    schedulePoll(hidden, -100);
    vi.advanceTimersByTime(HIDDEN_POLL_INTERVAL_MS - 1);
    expect(hidden).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(hidden).toHaveBeenCalledTimes(1);
  });

  it("ignores visibility events while still hidden and after firing", () => {
    setVisibility("hidden");
    const callback = vi.fn();
    schedulePoll(callback, 2000);
    setVisibility("hidden");
    vi.advanceTimersByTime(3000);
    expect(callback).not.toHaveBeenCalled();
    setVisibility("visible");
    expect(callback).toHaveBeenCalledTimes(1);
    setVisibility("hidden");
    setVisibility("visible");
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("runs an overdue backoff immediately on show and waits the rest otherwise", () => {
    setVisibility("hidden");
    const overdue = vi.fn();
    schedulePoll(overdue, 2000, { backoff: true });
    vi.advanceTimersByTime(3000);
    expect(overdue).not.toHaveBeenCalled();
    setVisibility("visible");
    vi.advanceTimersByTime(0);
    expect(overdue).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    const waiting = vi.fn();
    schedulePoll(waiting, 4000, { backoff: true });
    vi.advanceTimersByTime(1000);
    setVisibility("visible");
    expect(waiting).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2999);
    expect(waiting).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(waiting).toHaveBeenCalledTimes(1);
  });

  it("cancels pending waits and leaves finished waits alone", async () => {
    const waiter = createPollWaiter();
    const done = vi.fn();
    void waiter.wait(100).then(done);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toHaveBeenCalledTimes(1);
    waiter.cancelAll();

    const cancelled = vi.fn();
    void waiter.wait(100).then(cancelled);
    waiter.cancelAll();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("hands out a cancel function that never resolves the wait", async () => {
    let cancel: () => void = () => {};
    const done = vi.fn();
    void waitForPoll(100, (stop) => {
      cancel = stop;
    }).then(done);
    cancel();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(done).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back to the default interval for unusual attempt numbers", () => {
    expect(preparingPollDelay(0)).toBe(500);
    expect(preparingPollDelay(1)).toBe(1000);
    expect(preparingPollDelay(2)).toBe(2000);
    expect(preparingPollDelay(-1)).toBe(2000);
    expect(preparingPollDelay(Number.NaN)).toBe(2000);
    expect(preparingPollDelay(1.5, 3000)).toBe(3000);
    expect(FIRST_BACKOFF_MS).toBe(2000);
    expect(MAX_BACKOFF_MS).toBe(10_000);
  });
});
