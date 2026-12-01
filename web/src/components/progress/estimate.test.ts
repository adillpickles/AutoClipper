import { describe, expect, it } from "vitest";

import {
  CONFIRM_READINGS,
  formatEstimate,
  NO_ESTIMATE,
  steadyEstimate,
  type SteadyEstimate,
} from "./estimate";

/** The lines shown after each poll's `eta_s`. */
function shownAfter(readings: readonly (number | null)[]): (string | null)[] {
  let state: SteadyEstimate = NO_ESTIMATE;
  return readings.map((eta) => {
    state = steadyEstimate(state, eta);
    return state.shownS === null ? null : formatEstimate(state.shownS);
  });
}

describe("formatEstimate", () => {
  it("rounds more coarsely the longer it is", () => {
    expect(formatEstimate(0)).toBe("Less than a minute left");
    expect(formatEstimate(44)).toBe("Less than a minute left");
    expect(formatEstimate(70)).toBe("About a minute left");
    expect(formatEstimate(240)).toBe("About 4 min left");
    expect(formatEstimate(256)).toBe("About 4 min left");
    expect(formatEstimate(9 * 60 + 20)).toBe("About 9 min left");
    expect(formatEstimate(13 * 60)).toBe("About 15 min left");
    expect(formatEstimate(23 * 60)).toBe("About 25 min left");
    expect(formatEstimate(58 * 60)).toBe("About 1 h left");
    expect(formatEstimate(80 * 60)).toBe("About 1 h 15 min left");
    expect(formatEstimate(150 * 60)).toBe("About 2 h 30 min left");
  });
});

describe("steadyEstimate", () => {
  it("follows the estimate down at once", () => {
    expect(shownAfter([600, 480, 300, 30])).toEqual([
      "About 10 min left",
      "About 8 min left",
      "About 5 min left",
      "Less than a minute left",
    ]);
  });

  it("doesn't flicker when the estimate wobbles around a rounding edge", () => {
    // 210 s is where "About 4 min" turns into "About 3 min".
    expect(shownAfter([214, 207, 213, 206, 212])).toEqual([
      "About 4 min left",
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
    ]);
  });

  it("ignores a rise that comes and goes", () => {
    expect(shownAfter([240, 270, 235, 275, 240])).toEqual([
      "About 4 min left",
      "About 4 min left",
      "About 4 min left",
      "About 4 min left",
      "About 4 min left",
    ]);
  });

  it("follows a slow, lasting rise within a few polls", () => {
    // An overrunning stage: the estimate creeps up a little each poll.
    expect(shownAfter([180, 200, 215, 230, 245])).toEqual([
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
      "About 4 min left",
    ]);
  });

  it("doesn't stay on less than a minute when the server says more", () => {
    expect(shownAfter([30, 80, 85, 95])).toEqual([
      "Less than a minute left",
      "Less than a minute left",
      "Less than a minute left",
      "About 2 min left",
    ]);
  });

  it("shows a much longer estimate once a few polls in a row agree", () => {
    // A slow audio download: from about 3 minutes to about 13.
    const readings = [180, ...Array<number>(CONFIRM_READINGS).fill(780)];
    expect(shownAfter(readings)).toEqual([
      ...Array<string>(CONFIRM_READINGS).fill("About 3 min left"),
      "About 15 min left",
    ]);
  });

  it("starts counting again when the long estimate goes away before it's confirmed", () => {
    expect(shownAfter([180, 780, 780, 170, 780, 780])).toEqual([
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
      "About 3 min left",
    ]);
  });

  it("hides the line when the server has no estimate", () => {
    expect(shownAfter([null, 240, null, Number.NaN, -5])).toEqual([
      null,
      "About 4 min left",
      null,
      null,
      null,
    ]);
  });
});
