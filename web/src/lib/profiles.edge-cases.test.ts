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
  clipLengthName,
  loadProfiles,
  outputsLabel,
  pickProfile,
  profileForServer,
  profileSummary,
  serverCapabilities,
  supportedCaptionStyle,
  supportedLayout,
} from "./profiles";

afterEach(() => {
  getProfiles.mockReset();
  updateProfiles.mockReset();
});

describe("profiles under malformed responses", () => {
  it("falls back to the built-ins for non-array profile lists", async () => {
    for (const bad of [
      { profiles: "not-an-array", default_profile_id: "clips" },
      { profiles: null, default_profile_id: "clips" },
      { profiles: {}, default_profile_id: "clips" },
      {},
      null,
    ]) {
      getProfiles.mockResolvedValueOnce(bad);
      await expect(loadProfiles()).resolves.toEqual(DEFAULT_PROFILE_SETTINGS);
    }
  });

  it("keeps a non-empty array from the server and picks a safe profile", async () => {
    const custom = {
      profiles: [{ ...BUILTIN_PROFILES[2], name: "Only" }],
      default_profile_id: "missing",
    };
    getProfiles.mockResolvedValueOnce(custom);
    await expect(loadProfiles()).resolves.toEqual(custom);
    expect(pickProfile(custom, "missing").profile_id).toBe("highlights");
    expect(
      pickProfile({ profiles: [], default_profile_id: "x" }, "x").profile_id,
    ).toBe("clips");
  });

  it("handles unknown and empty capability lists", () => {
    const caps = serverCapabilities({
      status: "ok",
      schema_version: "1.2",
      job_runner: "pipeline",
      captions_available: true,
      caption_styles: ["neon", "classic"],
      layouts: ["hologram"],
      caption_options: null as never,
    });
    expect(caps).toEqual({
      captionsAvailable: true,
      captionStyles: ["classic"],
      layouts: ["center_crop"],
      captionOptions: false,
    });
    expect(
      serverCapabilities({
        status: "ok",
        schema_version: "1.2",
        job_runner: "pipeline",
        captions_available: false,
        caption_styles: [],
        layouts: [],
      }),
    ).toMatchObject({
      captionsAvailable: false,
      captionStyles: ["classic"],
      layouts: ["center_crop"],
    });
    expect(supportedCaptionStyle("neon", caps)).toBe("classic");
    expect(supportedLayout("hologram", caps)).toBe("center_crop");
  });

  it("summarizes profiles with unicode names and no outputs", () => {
    const caps = serverCapabilities(null);
    expect(
      profileSummary(
        {
          ...BUILTIN_PROFILES[0],
          name: "  Clips  ",
          caption_style: "bold",
        },
        caps,
      ),
    ).toBe("Split facecam · Classic captions · Auto");
    expect(
      profileSummary(
        {
          ...BUILTIN_PROFILES[0],
          name: "加藤純一",
          outputs: { clips: false, highlights: false },
          captions: false,
          clip_length: "short",
        },
        caps,
      ),
    ).toBe("Nothing · No captions · Short");
    expect(outputsLabel({ clips: false, highlights: false })).toBe("Nothing");
    expect(profileForServer(BUILTIN_PROFILES[0], caps)).toMatchObject({
      layout: "stacked",
      caption_style: "classic",
    });
  });

  it("names known clip lengths", () => {
    expect(clipLengthName("auto")).toBe("Auto");
    expect(clipLengthLabel("medium")).toBe("Medium (30–60s)");
  });
});
