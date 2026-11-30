// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLAIM_TTL_MS,
  claimVod,
  MAX_LEDGER_ENTRIES,
  parseLedger,
  QUEUE_LEDGER_KEY,
  readLedger,
  releaseVod,
  resetLedgerCache,
  settleVod,
  subscribeLedger,
} from "./queue-ledger";

const T0 = new Date("2026-11-30T12:00:00Z");

describe("queue ledger", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetLedgerCache();
  });

  it("claims a VOD, records its job and blocks a second claim meanwhile", () => {
    expect(claimVod("v1", "user_001", "manual", T0)).toBe(true);
    // Another tab (or a click during "Process all") asks while the request is in flight.
    expect(claimVod("v1", "user_001", "manual", T0)).toBe(false);
    settleVod("v1", "job_1");
    expect(readLedger().v1).toEqual({
      job_id: "job_1",
      channel: "user_001",
      by: "manual",
      at: T0.toISOString(),
      attempts: 0,
    });
    // With a job recorded, a new claim (trying a failed job again) is the caller's call.
    expect(claimVod("v1", "user_001", "auto", T0)).toBe(true);
    expect(readLedger().v1.attempts).toBe(1);
    expect(readLedger().v1.job_id).toBeNull();
  });

  it("lets a claim a closed tab left behind expire", () => {
    expect(claimVod("v1", "user_001", "auto", T0)).toBe(true);
    const later = new Date(T0.getTime() + CLAIM_TTL_MS + 1);
    expect(claimVod("v1", "user_001", "auto", later)).toBe(true);
    expect(readLedger().v1.attempts).toBe(2);
  });

  it("drops a claim whose request failed", () => {
    claimVod("v1", "user_001", "manual", T0);
    releaseVod("v1");
    expect(readLedger()).toEqual({});
    expect(window.localStorage.getItem(QUEUE_LEDGER_KEY)).toBeNull();
    expect(claimVod("v1", "user_001", "manual", T0)).toBe(true);
  });

  it("is shared through localStorage and tells listeners", () => {
    const listener = vi.fn();
    const stop = subscribeLedger(listener);
    claimVod("v1", "user_001", "manual", T0);
    expect(listener).toHaveBeenCalledTimes(1);
    // Another tab writes.
    window.localStorage.setItem(
      QUEUE_LEDGER_KEY,
      JSON.stringify({
        v2: { job_id: "job_2", channel: "c", by: "auto", at: T0.toISOString() },
      }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", { key: QUEUE_LEDGER_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
    expect(Object.keys(readLedger())).toEqual(["v2"]);
    stop();
  });

  it("keeps the newest entries only", () => {
    for (let i = 0; i <= MAX_LEDGER_ENTRIES; i += 1) {
      claimVod(`v${i}`, "c", "manual", new Date(T0.getTime() + i * 1000));
    }
    const ledger = readLedger();
    expect(Object.keys(ledger)).toHaveLength(MAX_LEDGER_ENTRIES);
    expect(ledger.v0).toBeUndefined();
    expect(ledger[`v${MAX_LEDGER_ENTRIES}`]).toBeDefined();
  });

  it("drops broken entries when parsing", () => {
    expect(parseLedger(null)).toEqual({});
    expect(parseLedger("not json")).toEqual({});
    expect(parseLedger("[]")).toEqual({});
    expect(
      parseLedger(
        JSON.stringify({
          good: { job_id: "", channel: "c", by: "auto", at: T0.toISOString() },
          no_time: { job_id: "j", channel: "c", by: "auto" },
          bad: null,
        }),
      ),
    ).toEqual({
      good: {
        job_id: null,
        channel: "c",
        by: "auto",
        at: T0.toISOString(),
        attempts: 0,
      },
    });
  });
});
