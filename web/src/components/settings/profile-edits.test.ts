import { describe, expect, it } from "vitest";

import type { Profile, ProfileSettings } from "@/lib/api/types";
import { BUILTIN_PROFILES, serverCapabilities } from "@/lib/profiles";

import {
  addProfile,
  canAddProfile,
  deleteProfile,
  duplicateProfile,
  makeDefault,
  newProfileId,
  nextDefaultAfterDelete,
  renameProfile,
  uniqueProfileName,
  updateProfile,
} from "./profile-edits";

const ALL = serverCapabilities({
  status: "ok",
  schema_version: "1.2",
  job_runner: "mock",
  captions_available: true,
  caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
  layouts: ["center_crop", "stacked", "fit", "screenshare"],
});

function custom(id: string, name: string): Profile {
  return { ...BUILTIN_PROFILES[0], profile_id: id, name, builtin: false };
}

function settings(extra: Profile[] = [], defaultId = "clips"): ProfileSettings {
  return {
    profiles: [...structuredClone(BUILTIN_PROFILES), ...extra],
    default_profile_id: defaultId,
  };
}

describe("names and IDs", () => {
  it("picks an unused ID the server accepts", () => {
    const id = newProfileId([], () => 0.5);
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(newProfileId([custom(id, "A")], () => 0.5)).toBe(`${id}_2`);
  });

  it("numbers a name that's taken and keeps it within 40 characters", () => {
    const list = [custom("a", "New profile"), custom("b", "new profile 2")];
    expect(uniqueProfileName("Recap", list)).toBe("Recap");
    expect(uniqueProfileName("New profile", list)).toBe("New profile 3");
    const long = "x".repeat(45);
    expect(uniqueProfileName(long, [])).toHaveLength(40);
    expect(uniqueProfileName(long, [custom("c", "x".repeat(40))])).toBe(
      `${"x".repeat(38)} 2`,
    );
  });
});

describe("addProfile and duplicateProfile", () => {
  it("adds a custom profile with the Clips options at the end", () => {
    const added = addProfile(settings(), ALL, () => 0.25);
    expect(added).not.toBeNull();
    const profile = added!.settings.profiles[3];
    expect(profile).toMatchObject({
      profile_id: added!.profileId,
      name: "New profile",
      builtin: false,
      outputs: { clips: true, highlights: false },
      layout: "stacked",
      caption_style: "classic",
      clip_length: "auto",
    });
  });

  it("uses a layout this server renders", () => {
    const cropOnly = serverCapabilities({
      status: "ok",
      schema_version: "1.2",
      job_runner: "pipeline",
      captions_available: true,
      layouts: ["center_crop"],
    });
    expect(addProfile(settings(), cropOnly)!.settings.profiles[3].layout).toBe(
      "center_crop",
    );
  });

  it("copies a profile right after it, as a custom one", () => {
    const copy = duplicateProfile(settings([custom("x", "Recap")]), "clips");
    expect(copy!.settings.profiles.map((p) => p.name)).toEqual([
      "Clips",
      "Clips copy",
      "Clips + highlights",
      "Highlights",
      "Recap",
    ]);
    expect(copy!.settings.profiles[1]).toMatchObject({
      profile_id: copy!.profileId,
      builtin: false,
    });
  });

  it("stops at 8 profiles", () => {
    const full = settings(
      ["a", "b", "c", "d", "e"].map((id) => custom(id, id)),
    );
    expect(canAddProfile(full)).toBe(false);
    expect(addProfile(full, ALL)).toBeNull();
    expect(duplicateProfile(full, "clips")).toBeNull();
  });
});

describe("renameProfile and updateProfile", () => {
  it("trims the name and ignores a blank one", () => {
    const start = settings();
    const renamed = renameProfile(start, "highlights", "  Recaps  ");
    expect(renamed.profiles[2].name).toBe("Recaps");
    expect(renameProfile(start, "highlights", "   ")).toBe(start);
    expect(renameProfile(start, "highlights", "Highlights")).toBe(start);
  });

  it("changes one profile's options", () => {
    const next = updateProfile(settings(), "clips", { clip_length: "long" });
    expect(next.profiles[0].clip_length).toBe("long");
    expect(next.profiles[1].clip_length).toBe("auto");
  });
});

describe("deleteProfile and makeDefault", () => {
  it("never deletes a built-in", () => {
    const start = settings();
    expect(deleteProfile(start, "clips")).toBe(start);
  });

  it("makes the first built-in the default when the default goes", () => {
    const start = settings([custom("mine", "Mine")], "mine");
    expect(nextDefaultAfterDelete(start, "mine")?.profile_id).toBe("clips");
    expect(deleteProfile(start, "mine")).toEqual(settings());
    // The first built-in in list order, wherever the list has it.
    const [clips, both, highlights, mine] = start.profiles;
    const reordered: ProfileSettings = {
      profiles: [mine, highlights, clips, both],
      default_profile_id: "mine",
    };
    expect(deleteProfile(reordered, "mine").default_profile_id).toBe(
      "highlights",
    );
  });

  it("keeps the default when another profile goes", () => {
    const start = settings([custom("mine", "Mine")], "highlights");
    expect(nextDefaultAfterDelete(start, "mine")).toBeNull();
    expect(deleteProfile(start, "mine").default_profile_id).toBe("highlights");
  });

  it("makes a profile the default", () => {
    const start = settings();
    expect(makeDefault(start, "highlights").default_profile_id).toBe(
      "highlights",
    );
    expect(makeDefault(start, "clips")).toBe(start);
    expect(makeDefault(start, "gone")).toBe(start);
  });
});
