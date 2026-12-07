import { describe, expect, it } from "vitest";

import {
  IDLE,
  parseWalkthroughState,
  triggersOf,
  walkthroughReducer,
  type WalkthroughAction,
  type WalkthroughState,
} from "./model";

const run = (
  actions: WalkthroughAction[],
  count = 3,
  start: WalkthroughState = IDLE,
) =>
  actions.reduce(
    (state, action) => walkthroughReducer(state, action, count),
    start,
  );

describe("walkthroughReducer", () => {
  it("goes through the steps in order and finishes after the last", () => {
    let state = walkthroughReducer(IDLE, { type: "start" }, 3);
    const seen = [state.index];
    while (state.status === "running") {
      state = walkthroughReducer(state, { type: "next" }, 3);
      if (state.status === "running") seen.push(state.index);
    }
    expect(seen).toEqual([0, 1, 2]);
    expect(state).toEqual({ status: "finished", index: 2 });
  });

  it("goes back, but not before the first step", () => {
    expect(
      run([{ type: "start" }, { type: "next" }, { type: "back" }]),
    ).toEqual({ status: "running", index: 0 });
    expect(run([{ type: "start" }, { type: "back" }])).toEqual({
      status: "running",
      index: 0,
    });
  });

  it("skips from any step and ignores steps after that", () => {
    const skipped = run([
      { type: "start" },
      { type: "next" },
      { type: "skip" },
    ]);
    expect(skipped).toEqual({ status: "skipped", index: 1 });
    expect(run([{ type: "next" }, { type: "back" }], 3, skipped)).toEqual(
      skipped,
    );
  });

  it("restarts at the first step after finishing or skipping", () => {
    const finished = run([
      { type: "start" },
      { type: "next" },
      { type: "next" },
      { type: "next" },
    ]);
    expect(finished.status).toBe("finished");
    expect(walkthroughReducer(finished, { type: "restart" }, 3)).toEqual({
      status: "running",
      index: 0,
    });
    const skipped = run([{ type: "start" }, { type: "skip" }]);
    expect(walkthroughReducer(skipped, { type: "restart" }, 3)).toEqual({
      status: "running",
      index: 0,
    });
  });

  it("moves on from a step's trigger only while that step shows", () => {
    const atOne = run([{ type: "start" }, { type: "next" }]);
    // A late trigger from step 0 doesn't skip step 1.
    expect(
      walkthroughReducer(atOne, { type: "advanceFrom", index: 0 }, 3),
    ).toBe(atOne);
    expect(
      walkthroughReducer(atOne, { type: "advanceFrom", index: 1 }, 3),
    ).toEqual({ status: "running", index: 2 });
    expect(
      walkthroughReducer(
        { status: "running", index: 2 },
        { type: "advanceFrom", index: 2 },
        3,
      ),
    ).toEqual({ status: "finished", index: 2 });
  });

  it("keeps indexes inside the steps", () => {
    expect(run([{ type: "start", index: 9 }])).toEqual({
      status: "running",
      index: 2,
    });
    expect(run([{ type: "start" }, { type: "goTo", index: -4 }])).toEqual({
      status: "running",
      index: 0,
    });
    // An empty walkthrough never runs.
    expect(walkthroughReducer(IDLE, { type: "start" }, 0)).toBe(IDLE);
  });
});

describe("parseWalkthroughState", () => {
  it("reads a stored state and clamps its step", () => {
    expect(parseWalkthroughState('{"status":"running","index":7}', 3)).toEqual({
      status: "running",
      index: 2,
    });
  });

  it("refuses what isn't a state", () => {
    expect(parseWalkthroughState(null, 3)).toBeNull();
    expect(parseWalkthroughState("not json", 3)).toBeNull();
    expect(
      parseWalkthroughState('{"status":"flying","index":0}', 3),
    ).toBeNull();
    expect(parseWalkthroughState('{"status":"running"}', 3)).toBeNull();
  });
});

describe("triggersOf", () => {
  it("lists one trigger, many, or none", () => {
    const one = { kind: "appears", selector: "#x" } as const;
    expect(triggersOf({ id: "a", title: "", body: "" })).toEqual([]);
    expect(
      triggersOf({ id: "a", title: "", body: "", advanceOn: one }),
    ).toEqual([one]);
    expect(
      triggersOf({ id: "a", title: "", body: "", advanceOn: [one, one] }),
    ).toHaveLength(2);
  });
});
