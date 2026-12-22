// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearRememberedTrim,
  isTrimReset,
  rememberExport,
  rememberTrim,
  rememberedExport,
  rememberedTrim,
  rememberedTrims,
} from "./job-state";

describe("job-state with hostile storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("stores trims for candidate ids that collide with object prototype names", () => {
    rememberTrim("job_1", "__proto__", { start_s: 10, end_s: 20 });
    expect(rememberedTrim("job_1", "__proto__")).toEqual({
      start_s: 10,
      end_s: 20,
    });
    const trims = rememberedTrims("job_1");
    expect(Object.hasOwn(trims, "__proto__")).toBe(true);
    expect(trims["__proto__"]).toEqual({ start_s: 10, end_s: 20 });

    clearRememberedTrim("job_1", "__proto__", { recordReset: true });
    expect(isTrimReset("job_1", "__proto__")).toBe(true);
    expect(rememberedTrim("job_1", "__proto__")).toBeNull();
    clearRememberedTrim("job_1", "__proto__");
    expect(isTrimReset("job_1", "__proto__")).toBe(false);
    expect(window.localStorage.getItem("autoclipper.trims.job_1")).toBeNull();

    rememberExport("job_1", "__proto__", "exp_1");
    expect(rememberedExport("job_1", "__proto__")).toBe("exp_1");
  });

  it("keeps a trim for a candidate named constructor or toString", () => {
    for (const id of ["constructor", "toString", "hasOwnProperty"]) {
      rememberTrim("job_1", id, { start_s: 5, end_s: 9 });
      expect(rememberedTrim("job_1", id)).toEqual({ start_s: 5, end_s: 9 });
    }
    expect(Object.keys(rememberedTrims("job_1"))).toEqual([
      "constructor",
      "toString",
      "hasOwnProperty",
    ]);
  });

  it("survives corrupt JSON and non-object payloads", () => {
    window.localStorage.setItem("autoclipper.trims.job_1", "{not-json");
    expect(rememberedTrims("job_1")).toEqual({});
    expect(rememberedTrim("job_1", "c1")).toBeNull();
    expect(isTrimReset("job_1", "c1")).toBe(false);

    for (const payload of ["null", "[]", '"text"', "42"]) {
      window.localStorage.setItem("autoclipper.trims.job_1", payload);
      expect(rememberedTrims("job_1")).toEqual({});
    }

    window.localStorage.setItem(
      "autoclipper.exports.job_1",
      JSON.stringify({ c1: "exp_1", c2: "", c3: 42, c4: null }),
    );
    expect(rememberedExport("job_1", "c1")).toBe("exp_1");
    expect(rememberedExport("job_1", "c2")).toBeNull();
    expect(rememberedExport("job_1", "c3")).toBeNull();
    expect(rememberedExport("job_1", "c4")).toBeNull();
    expect(rememberedExport("job_1", "__proto__")).toBeNull();

    window.localStorage.setItem("autoclipper.exports.job_1", "null");
    expect(rememberedExport("job_1", "c1")).toBeNull();
  });

  it("rejects non-finite and reversed trims without touching existing ones", () => {
    rememberTrim("job_1", "c1", { start_s: 10, end_s: 20 });
    for (const trim of [
      { start_s: Infinity, end_s: 20 },
      { start_s: 10, end_s: Number.NaN },
      { start_s: 20, end_s: 10 },
      { start_s: -1, end_s: 10 },
      { start_s: 10, end_s: 10 },
    ]) {
      rememberTrim("job_1", "c1", trim);
    }
    expect(rememberedTrim("job_1", "c1")).toEqual({ start_s: 10, end_s: 20 });
  });

  it("swallows localStorage failures on every operation", () => {
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    expect(rememberedExport("job_1", "c1")).toBeNull();
    expect(rememberedTrims("job_1")).toEqual({});
    expect(isTrimReset("job_1", "c1")).toBe(false);
    expect(() => rememberExport("job_1", "c1", "exp_1")).not.toThrow();
    expect(() =>
      rememberTrim("job_1", "c1", { start_s: 1, end_s: 2 }),
    ).not.toThrow();
    expect(() => clearRememberedTrim("job_1", "c1")).not.toThrow();
    getItem.mockRestore();

    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    expect(() => rememberExport("job_1", "c1", "exp_1")).not.toThrow();
    expect(() =>
      rememberTrim("job_1", "c1", { start_s: 1, end_s: 2 }),
    ).not.toThrow();
    setItem.mockRestore();
  });

  it("does not write anything when clearing an unknown trim without a reset", () => {
    clearRememberedTrim("job_1", "missing");
    expect(window.localStorage.getItem("autoclipper.trims.job_1")).toBeNull();
    rememberTrim("job_1", "c1", { start_s: 1, end_s: 2 });
    clearRememberedTrim("job_1", "missing");
    expect(rememberedTrims("job_1")).toEqual({
      c1: { start_s: 1, end_s: 2 },
    });
  });
});
