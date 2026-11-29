import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/client";
import type { ProfileSettings } from "@/lib/api/types";
import { DEFAULT_PROFILE_SETTINGS } from "@/lib/profiles";

import { ProfileAutosaver, type SaveStatus } from "./profile-autosave";
import { renameProfile, updateProfile } from "./profile-edits";

const DELAY = 500;

function setup(
  save: (settings: ProfileSettings) => Promise<ProfileSettings> = async (s) =>
    structuredClone(s),
) {
  const statuses: SaveStatus["kind"][] = [];
  const shown: ProfileSettings[] = [];
  const saveFn = vi.fn(save);
  const saver = new ProfileAutosaver(
    structuredClone(DEFAULT_PROFILE_SETTINGS),
    {
      settings: (s) => shown.push(s),
      status: (s) => statuses.push(s.kind),
    },
    saveFn,
    DELAY,
  );
  return { saver, saveFn, statuses, shown };
}

const longClips = (s: ProfileSettings) =>
  updateProfile(s, "clips", { clip_length: "long" });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ProfileAutosaver", () => {
  it("shows an edit at once and saves once the edits pause", async () => {
    const { saver, saveFn, statuses, shown } = setup();
    saver.edit(longClips);
    saver.edit((s) => renameProfile(s, "clips", "Shorts"));
    expect(shown.at(-1)?.profiles[0]).toMatchObject({
      name: "Shorts",
      clip_length: "long",
    });
    expect(statuses.at(-1)).toBe("pending");

    await vi.advanceTimersByTimeAsync(DELAY - 1);
    expect(saveFn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(saveFn).toHaveBeenCalledTimes(1);
    expect(saveFn.mock.calls[0][0].profiles[0]).toMatchObject({
      name: "Shorts",
      clip_length: "long",
    });
    expect(statuses.slice(-2)).toEqual(["saving", "saved"]);
    expect(saver.dirty).toBe(false);
  });

  it("saves list changes at once", async () => {
    const { saver, saveFn } = setup();
    saver.edit((s) => ({ ...s, default_profile_id: "highlights" }), {
      now: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(saveFn).toHaveBeenCalledTimes(1);
  });

  it("runs one save at a time and saves edits made meanwhile after it", async () => {
    let finish: (() => void) | null = null;
    const { saver, saveFn, statuses } = setup(
      (s) =>
        new Promise((resolve) => {
          finish = () => resolve(structuredClone(s));
        }),
    );
    saver.edit(longClips, { now: true });
    expect(saveFn).toHaveBeenCalledTimes(1);
    saver.edit((s) => renameProfile(s, "clips", "Shorts"), { now: true });
    expect(saveFn).toHaveBeenCalledTimes(1);

    finish!();
    await vi.advanceTimersByTimeAsync(0);
    expect(saveFn).toHaveBeenCalledTimes(2);
    expect(saveFn.mock.calls[1][0].profiles[0].name).toBe("Shorts");
    finish!();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toBe("saved");
  });

  it("keeps the edits when a save fails, and a retry saves them", async () => {
    const save = vi
      .fn<(s: ProfileSettings) => Promise<ProfileSettings>>()
      .mockRejectedValueOnce(
        new ApiRequestError(422, {
          code: "invalid_profiles",
          message: "Two profiles have the same ID.",
          details: null,
        }),
      )
      .mockImplementation(async (s) => structuredClone(s));
    const statuses: SaveStatus[] = [];
    const saver = new ProfileAutosaver(
      structuredClone(DEFAULT_PROFILE_SETTINGS),
      { settings: () => {}, status: (s) => statuses.push(s) },
      save,
      DELAY,
    );
    saver.edit(longClips, { now: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toEqual({
      kind: "failed",
      message: "Two profiles have the same ID.",
    });
    expect(saver.current.profiles[0].clip_length).toBe("long");
    expect(saver.dirty).toBe(true);

    await saver.flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].profiles[0].clip_length).toBe("long");
    expect(statuses.at(-1)?.kind).toBe("saved");
  });

  it("says the server couldn't be reached on a network error", async () => {
    const statuses: SaveStatus[] = [];
    const saver = new ProfileAutosaver(
      structuredClone(DEFAULT_PROFILE_SETTINGS),
      { settings: () => {}, status: (s) => statuses.push(s) },
      () => Promise.reject(new TypeError("Failed to fetch")),
      DELAY,
    );
    saver.edit(longClips, { now: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toEqual({
      kind: "failed",
      message: "Couldn't reach the server.",
    });
  });

  it("saves a waiting edit when the page is left", async () => {
    const { saver, saveFn } = setup();
    saver.edit(longClips);
    saver.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(saveFn).toHaveBeenCalledTimes(1);
    // Nothing left to save: leaving again does nothing.
    saver.dispose();
    await vi.advanceTimersByTimeAsync(DELAY);
    expect(saveFn).toHaveBeenCalledTimes(1);
  });

  it("doesn't save an edit that was undone", async () => {
    const { saver, saveFn, statuses } = setup();
    saver.edit(longClips);
    saver.edit((s) => updateProfile(s, "clips", { clip_length: "auto" }));
    await vi.advanceTimersByTimeAsync(DELAY);
    expect(saveFn).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toBe("idle");
  });
});
