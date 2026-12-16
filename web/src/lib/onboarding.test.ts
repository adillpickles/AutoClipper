import { afterEach, describe, expect, it, vi } from "vitest";

import { shouldAutoShowOnboarding } from "@/lib/onboarding";

const mode = vi.hoisted(() => ({ mock: false, sample: false }));

vi.mock("@/lib/api/mode", () => ({
  isMockMode: () => mode.mock,
  isSampleMode: () => mode.sample,
}));

describe("shouldAutoShowOnboarding", () => {
  afterEach(() => {
    mode.mock = false;
    mode.sample = false;
  });

  const pipeline = { job_runner: "pipeline" as const };

  it("opens on a real server with an empty library, once", () => {
    expect(
      shouldAutoShowOnboarding({
        health: pipeline,
        libraryTotal: 0,
        done: false,
      }),
    ).toBe(true);
    expect(
      shouldAutoShowOnboarding({
        health: pipeline,
        libraryTotal: 0,
        done: true,
      }),
    ).toBe(false);
  });

  it("stays closed for someone who already analyzed something", () => {
    expect(
      shouldAutoShowOnboarding({
        health: pipeline,
        libraryTotal: 1,
        done: false,
      }),
    ).toBe(false);
  });

  it("stays closed for mock servers, the browser mock and the sample", () => {
    expect(
      shouldAutoShowOnboarding({
        health: { job_runner: "mock" },
        libraryTotal: 0,
        done: false,
      }),
    ).toBe(false);
    mode.mock = true;
    expect(
      shouldAutoShowOnboarding({
        health: pipeline,
        libraryTotal: 0,
        done: false,
      }),
    ).toBe(false);
    mode.mock = false;
    mode.sample = true;
    expect(
      shouldAutoShowOnboarding({
        health: pipeline,
        libraryTotal: 0,
        done: false,
      }),
    ).toBe(false);
  });
});
