// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ sample: true }));

vi.mock("@/lib/api/mode", () => ({
  isSampleMode: () => mode.sample,
}));

import {
  blockInSample,
  closeSampleNote,
  DOWNLOAD_URL,
  isSampleBlocked,
  openSampleNote,
  SAMPLE_BASE,
  SAMPLE_BLOCKED_CODE,
  SAMPLE_NOTE_CLOSED_EVENT,
  SAMPLE_NOTE_EVENT,
  SAMPLE_NOTES,
  SAMPLE_TOUR_EVENT,
  SAMPLE_TOUR_STATE_KEY,
  sampleNote,
  sampleTourRunning,
  startSampleTour,
  subscribeSampleNote,
  type SampleAction,
} from "./sample-mode";

afterEach(() => {
  closeSampleNote();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  mode.sample = true;
});

describe("sample mode state and storage", () => {
  it("reads the tour state defensively", () => {
    expect(sampleTourRunning()).toBe(false);
    window.sessionStorage.setItem(
      SAMPLE_TOUR_STATE_KEY,
      JSON.stringify({ status: "running" }),
    );
    expect(sampleTourRunning()).toBe(true);
    mode.sample = false;
    expect(sampleTourRunning()).toBe(false);
    mode.sample = true;

    for (const raw of [
      "not json",
      "null",
      "[]",
      "42",
      JSON.stringify({ status: "done" }),
      JSON.stringify({ status: 1 }),
    ]) {
      window.sessionStorage.setItem(SAMPLE_TOUR_STATE_KEY, raw);
      expect(sampleTourRunning()).toBe(false);
    }
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    expect(sampleTourRunning()).toBe(false);
    getItem.mockRestore();
  });

  it("opens and closes notes with events and subscribers", () => {
    const listener = vi.fn();
    const openEvent = vi.fn();
    const closedEvent = vi.fn();
    const unsubscribe = subscribeSampleNote(listener);
    window.addEventListener(SAMPLE_NOTE_EVENT, openEvent);
    window.addEventListener(SAMPLE_NOTE_CLOSED_EVENT, closedEvent);

    expect(sampleNote()).toBeNull();
    closeSampleNote();
    expect(closedEvent).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();

    openSampleNote("delete");
    expect(sampleNote()).toBe("delete");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(openEvent.mock.calls[0][0].detail).toBe("delete");

    closeSampleNote();
    expect(sampleNote()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(closedEvent).toHaveBeenCalledTimes(1);

    unsubscribe();
    openSampleNote("export");
    expect(listener).toHaveBeenCalledTimes(2);
    closeSampleNote();
    window.removeEventListener(SAMPLE_NOTE_EVENT, openEvent);
    window.removeEventListener(SAMPLE_NOTE_CLOSED_EVENT, closedEvent);
  });

  it("blocks sample actions only when sample mode is on", () => {
    expect(blockInSample("analyze", false)).toBe(false);
    expect(sampleNote()).toBeNull();
    expect(blockInSample("analyze", true)).toBe(true);
    expect(sampleNote()).toBe("analyze");
    expect(blockInSample("export")).toBe(true);
    expect(sampleNote()).toBe("export");
  });

  it("recognizes blocked errors and ignores other shapes", () => {
    expect(isSampleBlocked({ error: { code: SAMPLE_BLOCKED_CODE } })).toBe(
      true,
    );
    expect(isSampleBlocked({ error: { code: "job_not_found" } })).toBe(false);
    expect(isSampleBlocked({ error: null })).toBe(false);
    expect(isSampleBlocked({ error: "sample_mode" })).toBe(false);
    expect(isSampleBlocked(null)).toBe(false);
    expect(isSampleBlocked("sample_mode")).toBe(false);
    expect(isSampleBlocked(undefined)).toBe(false);
  });

  it("dispatches the tour event and ships notes for every action", () => {
    const listener = vi.fn();
    window.addEventListener(SAMPLE_TOUR_EVENT, listener);
    startSampleTour();
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(SAMPLE_TOUR_EVENT, listener);

    const actions: SampleAction[] = [
      "analyze",
      "reanalyze",
      "export",
      "highlights",
      "download-all",
      "delete",
      "channels",
      "settings",
    ];
    for (const action of actions) {
      expect(SAMPLE_NOTES[action].title.length).toBeGreaterThan(0);
      expect(SAMPLE_NOTES[action].body.length).toBeGreaterThan(0);
    }
    expect(SAMPLE_BLOCKED_CODE).toBe("sample_mode");
    expect(SAMPLE_BASE.endsWith("/")).toBe(false);
    expect(DOWNLOAD_URL).toMatch(/^https:\/\//);
  });
});
