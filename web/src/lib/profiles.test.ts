import { afterEach, describe, expect, it, vi } from "vitest";

const getProfiles = vi.hoisted(() => vi.fn());
const updateProfiles = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({
  getApiClient: () => ({ getProfiles, updateProfiles }),
}));

import {
  BUILTIN_PROFILES,
  DEFAULT_PROFILE_SETTINGS,
  clipLengthLabel,
  loadProfiles,
  outputsLabel,
  pickProfile,
  profileForServer,
  profileSummary,
  saveProfiles,
  serverCapabilities,
  supportedCaptionStyle,
  supportedLayout,
} from "./profiles";

afterEach(() => {
  getProfiles.mockReset();
  updateProfiles.mockReset();
});

describe("loadProfiles", () => {
  it("returns the server's profiles", async () => {
    const custom = {
      profiles: [{ ...BUILTIN_PROFILES[1], name: "Both" }],
      default_profile_id: "clips_highlights",
    };
    getProfiles.mockResolvedValue(custom);
    await expect(loadProfiles()).resolves.toEqual(custom);
  });

  it("falls back to the built-ins when the server can't answer", async () => {
    getProfiles.mockRejectedValue(new Error("offline"));
    await expect(loadProfiles()).resolves.toEqual(DEFAULT_PROFILE_SETTINGS);
  });
});

describe("saveProfiles", () => {
  it("makes a load that starts meanwhile wait for the save", async () => {
    const saved = {
      profiles: [{ ...BUILTIN_PROFILES[0], name: "Shorts" }],
      default_profile_id: "clips",
    };
    let finish: () => void = () => {};
    updateProfiles.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(saved);
        }),
    );
    // The server answers with what it has at the time of the request.
    let stored: unknown = DEFAULT_PROFILE_SETTINGS;
    getProfiles.mockImplementation(async () => stored);

    const save = saveProfiles(saved);
    const load = loadProfiles();
    await Promise.resolve();
    expect(getProfiles).not.toHaveBeenCalled();
    stored = saved;
    finish();
    await expect(save).resolves.toEqual(saved);
    await expect(load).resolves.toEqual(saved);
  });

  it("makes a load wait for a save chained onto the one in flight", async () => {
    const first = {
      profiles: [{ ...BUILTIN_PROFILES[0], name: "Shorts" }],
      default_profile_id: "clips",
    };
    const second = { ...first, default_profile_id: "clips_highlights" };
    const finish: Array<() => void> = [];
    let stored: unknown = DEFAULT_PROFILE_SETTINGS;
    updateProfiles.mockImplementation(
      (body: unknown) =>
        new Promise((resolve) => {
          finish.push(() => {
            stored = body;
            resolve(body);
          });
        }),
    );
    getProfiles.mockImplementation(async () => stored);

    const save = saveProfiles(first);
    const load = loadProfiles();
    // As the auto-saver does: the next save goes out as soon as the first one settles.
    let chained: Promise<unknown> | null = null;
    void save.then(() => {
      chained = saveProfiles(second);
    });

    finish[0]();
    await save;
    await vi.waitFor(() => expect(chained).not.toBeNull());
    // The load is still waiting: reading now would give the list between the two saves.
    await Promise.resolve();
    expect(getProfiles).not.toHaveBeenCalled();

    finish[1]();
    await expect(load).resolves.toEqual(second);
    expect(getProfiles).toHaveBeenCalledTimes(1);
  });

  it("doesn't hold up loads after a failed save", async () => {
    updateProfiles.mockRejectedValue(new Error("offline"));
    getProfiles.mockResolvedValue(DEFAULT_PROFILE_SETTINGS);
    await expect(saveProfiles(DEFAULT_PROFILE_SETTINGS)).rejects.toThrow(
      "offline",
    );
    await expect(loadProfiles()).resolves.toEqual(DEFAULT_PROFILE_SETTINGS);
  });
});

describe("pickProfile", () => {
  const settings = {
    profiles: [...BUILTIN_PROFILES],
    default_profile_id: "highlights",
  };

  it("finds the asked-for profile, else the default", () => {
    expect(pickProfile(settings, "clips").profile_id).toBe("clips");
    expect(pickProfile(settings, "gone").profile_id).toBe("highlights");
    expect(pickProfile(settings, null).profile_id).toBe("highlights");
    expect(
      pickProfile(
        { profiles: [BUILTIN_PROFILES[1]], default_profile_id: "x" },
        null,
      ).profile_id,
    ).toBe("clips_highlights");
  });
});

describe("serverCapabilities", () => {
  it("offers the styles and layouts the server lists, in the picker's order", () => {
    expect(
      serverCapabilities({
        status: "ok",
        schema_version: "1.2",
        job_runner: "mock",
        captions_available: true,
        caption_styles: ["classic", "bold", "neon"],
        layouts: [
          "screenshare",
          "center_crop",
          "stacked",
          "fit",
          "configured_region",
        ],
      }),
    ).toEqual({
      captionsAvailable: true,
      captionStyles: ["classic", "bold"],
      layouts: ["stacked", "center_crop", "fit", "screenshare"],
      captionOptions: false,
    });
    // Pipeline mode before the new layouts render.
    expect(
      serverCapabilities({
        status: "ok",
        schema_version: "1.2",
        job_runner: "pipeline",
        captions_available: true,
        caption_styles: ["classic"],
        layouts: ["center_crop", "stacked"],
      }).layouts,
    ).toEqual(["stacked", "center_crop"]);
  });

  it("assumes classic captions and the two old layouts on an older server", () => {
    expect(
      serverCapabilities({
        status: "ok",
        schema_version: "1.1",
        job_runner: "pipeline",
        captions_available: false,
      }),
    ).toEqual({
      captionsAvailable: false,
      captionStyles: ["classic"],
      layouts: ["stacked", "center_crop"],
      captionOptions: false,
    });
    expect(serverCapabilities(null).captionStyles).toEqual(["classic"]);
  });

  it("renders caption options only on a server that says so", () => {
    const health = {
      status: "ok" as const,
      schema_version: "1.2",
      job_runner: "mock" as const,
      captions_available: true,
    };
    expect(
      serverCapabilities({ ...health, caption_options: true }).captionOptions,
    ).toBe(true);
    expect(
      serverCapabilities({ ...health, caption_options: false }).captionOptions,
    ).toBe(false);
    expect(serverCapabilities(health).captionOptions).toBe(false);
    expect(serverCapabilities(null).captionOptions).toBe(false);
  });

  it("replaces what the server can't do", () => {
    const old = serverCapabilities(null);
    expect(supportedCaptionStyle("karaoke", old)).toBe("classic");
    expect(supportedCaptionStyle("neon", old)).toBe("classic");
    expect(supportedCaptionStyle(null, old)).toBe("classic");
    expect(supportedLayout("screenshare", old)).toBe("stacked");
    expect(supportedLayout("center_crop", old)).toBe("center_crop");
    expect(supportedLayout("hologram", old)).toBe("stacked");
    expect(supportedLayout(null, old)).toBe("stacked");
    const cropOnly = serverCapabilities({
      status: "ok",
      schema_version: "1.2",
      job_runner: "pipeline",
      captions_available: true,
      layouts: ["center_crop"],
    });
    expect(supportedLayout("stacked", cropOnly)).toBe("center_crop");
  });
});

describe("profileForServer and profileSummary", () => {
  const ALL = serverCapabilities({
    status: "ok",
    schema_version: "1.2",
    job_runner: "mock",
    captions_available: true,
    caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
    layouts: ["center_crop", "stacked", "fit", "screenshare"],
  });
  const OLD = serverCapabilities(null);

  it("replaces a layout or caption style the server no longer lists", () => {
    const profile = {
      ...BUILTIN_PROFILES[1],
      layout: "screenshare",
      caption_style: "karaoke",
    };
    expect(profileForServer(profile, ALL)).toEqual(profile);
    expect(profileForServer(profile, OLD)).toMatchObject({
      layout: "stacked",
      caption_style: "classic",
    });
    expect(
      profileForServer({ ...profile, layout: null, caption_style: null }, OLD),
    ).toMatchObject({ layout: null, caption_style: null });
  });

  it("sums a profile up in one line", () => {
    expect(
      profileSummary({ ...BUILTIN_PROFILES[1], caption_style: "bold" }, ALL),
    ).toBe("Split facecam · Bold captions · Auto");
    expect(
      profileSummary(
        { ...BUILTIN_PROFILES[2], captions: false, clip_length: "long" },
        ALL,
      ),
    ).toBe("No captions · Long");
    // A profile not named after its outputs says what they are.
    expect(
      profileSummary({ ...BUILTIN_PROFILES[1], name: "Streams" }, ALL),
    ).toBe("Clips + highlights · Split facecam · Classic captions · Auto");
    // As this server would make it.
    expect(
      profileSummary(
        { ...BUILTIN_PROFILES[0], layout: "fit", caption_style: "bold" },
        { ...OLD, captionsAvailable: false },
      ),
    ).toBe("Split facecam · No captions · Auto");
  });
});

describe("labels", () => {
  it("names clip lengths and outputs", () => {
    expect(clipLengthLabel("auto")).toBe("Auto (20–45s)");
    expect(clipLengthLabel("long")).toBe("Long (60–90s)");
    expect(outputsLabel({ clips: true, highlights: true })).toBe(
      "Clips + highlights",
    );
    expect(outputsLabel({ clips: false, highlights: true })).toBe("Highlights");
  });
});
