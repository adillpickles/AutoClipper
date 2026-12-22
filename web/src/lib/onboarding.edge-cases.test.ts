// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ mock: false, sample: false }));

vi.mock("@/lib/api/mode", () => ({
  isMockMode: () => mode.mock,
  isSampleMode: () => mode.sample,
}));

import {
  markOnboardingDone,
  ONBOARDING_OPEN_EVENT,
  ONBOARDING_STORAGE_KEY,
  onboardingAvailable,
  onboardingDone,
  onboardingPossible,
  openOnboarding,
  shouldAutoShowOnboarding,
} from "./onboarding";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  mode.mock = false;
  mode.sample = false;
});

describe("onboarding storage and events under hostile conditions", () => {
  it("reads and writes the done flag, falling back safely when storage throws", () => {
    expect(onboardingDone()).toBe(false);
    markOnboardingDone();
    expect(window.localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("done");
    expect(onboardingDone()).toBe(true);

    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    expect(onboardingDone()).toBe(false);
    getItem.mockRestore();

    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    expect(() => markOnboardingDone()).not.toThrow();
    setItem.mockRestore();
  });

  it("treats only the exact done value as done", () => {
    for (const value of ["", "DONE", "true", "done "]) {
      window.localStorage.setItem(ONBOARDING_STORAGE_KEY, value);
      expect(onboardingDone()).toBe(false);
    }
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "done");
    expect(onboardingDone()).toBe(true);
  });

  it("opens the welcome screen by event", () => {
    const listener = vi.fn();
    window.addEventListener(ONBOARDING_OPEN_EVENT, listener);
    openOnboarding();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toBeInstanceOf(CustomEvent);
    window.removeEventListener(ONBOARDING_OPEN_EVENT, listener);
  });

  it("only allows onboarding against a real pipeline server with an empty library", () => {
    expect(onboardingPossible()).toBe(true);
    expect(onboardingAvailable({ job_runner: "pipeline" })).toBe(true);
    expect(onboardingAvailable({ job_runner: "mock" })).toBe(false);
    expect(
      shouldAutoShowOnboarding({
        health: { job_runner: "pipeline" },
        libraryTotal: Number.NaN,
        done: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoShowOnboarding({
        health: { job_runner: "pipeline" },
        libraryTotal: -1,
        done: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoShowOnboarding({
        health: { job_runner: "pipeline" },
        libraryTotal: 0,
        done: false,
      }),
    ).toBe(true);

    mode.mock = true;
    expect(onboardingPossible()).toBe(false);
    expect(onboardingAvailable({ job_runner: "pipeline" })).toBe(false);
    mode.mock = false;
    mode.sample = true;
    expect(onboardingPossible()).toBe(false);
  });
});
