import { afterEach, describe, expect, it, vi } from "vitest";

const getProfiles = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({
  getApiClient: () => ({ getProfiles }),
}));

import {
  BUILTIN_PROFILES,
  DEFAULT_PROFILE_SETTINGS,
  clipLengthLabel,
  loadProfiles,
  outputsLabel,
  pickProfile,
  serverCapabilities,
  supportedCaptionStyle,
  supportedLayout,
} from "./profiles";

afterEach(() => {
  getProfiles.mockReset();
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
    });
    expect(serverCapabilities(null).captionStyles).toEqual(["classic"]);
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
