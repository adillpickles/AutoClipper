// @vitest-environment jsdom

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SampleTour } from "./sample-tour";

const state = vi.hoisted(() => ({
  pathname: "/jobs/job1/results/c001",
  search: "",
}));

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
  useSearchParams: () => new URLSearchParams(state.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({
      listJobs: async () => ({
        items: [{ job_id: "job1" }],
        total: 1,
        next_cursor: null,
      }),
    }),
  };
});

vi.mock("@/lib/api/sample", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/sample")>(
      "@/lib/api/sample",
    );
  return {
    ...actual,
    loadSampleCuration: vi.fn(async () => ({
      job: null,
      tourCandidateId: "c001",
      tourRank: 1,
      totalHidden: 0,
      totalHiddenForLanguage: 0,
    })),
    setSampleRendersUnchanged: vi.fn(),
  };
});

function cardStep(): string | null {
  return (
    document
      .querySelector<HTMLElement>("[data-walkthrough-card]")
      ?.getAttribute("data-walkthrough-step") ?? null
  );
}

function pause(): Element | null {
  return document.querySelector("[data-walkthrough-pause]");
}

beforeEach(() => {
  state.pathname = "/jobs/job1/results/c001";
  state.search = "";
  window.sessionStorage.setItem(
    "autoclipper.sample-tour",
    JSON.stringify({ status: "running", index: 3 }),
  );
  window.sessionStorage.setItem(
    "autoclipper.sample-tour.context",
    JSON.stringify({ jobId: "job1", candidateId: "c001", rank: 1 }),
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return {
        top: 100,
        left: 100,
        width: 80,
        height: 40,
        bottom: 140,
        right: 180,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      } as DOMRect;
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe("SampleTour route reconciliation", () => {
  it("keeps the open-editor to captions pause when the editor route arrives", async () => {
    render(
      <>
        <SampleTour />
        <button type="button" data-tour="editor-captions">
          Captions
        </button>
      </>,
    );

    // Landing on the editor route from Open the editor starts the calm pause on that step; the
    // route sync must not jump straight to captions.
    await waitFor(
      () => {
        expect(cardStep()).toBe("open-editor");
        expect(pause()).not.toBeNull();
      },
      { timeout: 3000 },
    );
    expect(
      document.querySelector("[data-walkthrough-card] h2")?.textContent,
    ).toBe("Open the editor");
    // The captions card waits until the pause has filled, then appears.
    expect(
      Array.from(document.querySelectorAll("[data-walkthrough-card] h2")).some(
        (heading) => heading.textContent === "Pick a caption colour",
      ),
    ).toBe(false);
    await waitFor(
      () => {
        expect(cardStep()).toBe("captions");
        expect(pause()).toBeNull();
      },
      { timeout: 3000 },
    );
    expect(
      document.querySelector("[data-walkthrough-card] h2")?.textContent,
    ).toBe("Pick a caption colour");
  });
});
