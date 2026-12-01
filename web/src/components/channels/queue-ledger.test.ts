// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLAIM_TTL_MS,
  claimVod,
  ledgerWritable,
  MAX_LEDGER_ENTRIES,
  parseLedger,
  probeLedger,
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
      pending: false,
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

  it("frees a VOD whose request failed and keeps its attempt count", () => {
    claimVod("v1", "user_001", "auto", T0);
    const failedAt = new Date(T0.getTime() + 5000);
    releaseVod("v1", failedAt);
    expect(readLedger().v1).toEqual({
      job_id: null,
      pending: false,
      channel: "user_001",
      by: "auto",
      at: failedAt.toISOString(),
      attempts: 1,
    });
    expect(claimVod("v1", "user_001", "auto", failedAt)).toBe(true);
    expect(readLedger().v1.attempts).toBe(2);
  });

  it("doesn't let a claim dated in the future block (the clock moved back)", () => {
    expect(
      claimVod("v1", "user_001", "manual", new Date(T0.getTime() + 3_600_000)),
    ).toBe(true);
    expect(claimVod("v1", "user_001", "manual", T0)).toBe(true);
  });

  it("knows when it can't save, and the checker's claims fail then", () => {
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
    expect(ledgerWritable()).toBe(false);
    expect(claimVod("v1", "user_001", "auto", T0)).toBe(false);
    // A click still queues (the server reuses jobs); the tab keeps its copy.
    expect(claimVod("v2", "user_001", "manual", T0)).toBe(true);
    vi.restoreAllMocks();
    expect(probeLedger()).toBe(true);
    expect(ledgerWritable()).toBe(true);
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
        // An entry from before `pending` existed: without a job, it was a claim.
        pending: true,
        channel: "c",
        by: "auto",
        at: T0.toISOString(),
        attempts: 0,
      },
    });
  });
});
