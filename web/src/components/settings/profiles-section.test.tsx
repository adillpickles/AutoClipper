// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Profile, ProfileSettings } from "@/lib/api/types";
import { BUILTIN_PROFILES, type ServerCapabilities } from "@/lib/profiles";

import { ProfilesSection } from "./profiles-section";

const state = vi.hoisted(() => ({
  updateProfiles: vi.fn(),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({ updateProfiles: state.updateProfiles }),
  };
});

const CAPS: ServerCapabilities = {
  captionsAvailable: true,
  captionStyles: ["classic", "bold", "karaoke", "boxed", "minimal"],
  layouts: ["stacked", "center_crop", "fit", "screenshare"],
  captionOptions: true,
};

/** Longer than the auto-save pause. */
const SAVE_WAIT = { timeout: 3000 };

function custom(id: string, name: string, extra: Partial<Profile> = {}) {
  return {
    ...BUILTIN_PROFILES[0],
    profile_id: id,
    name,
    builtin: false,
    ...extra,
  };
}

function profiles(extra: Profile[] = [], defaultId = "clips"): ProfileSettings {
  return {
    profiles: [...structuredClone(BUILTIN_PROFILES), ...extra],
    default_profile_id: defaultId,
  };
}

function lastSaved(): ProfileSettings {
  const calls = state.updateProfiles.mock.calls;
  return calls[calls.length - 1][0] as ProfileSettings;
}

function row(name: string): HTMLElement {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rows = screen.getAllByTestId("profile-row");
  const match = rows.find((element) =>
    within(element).queryByRole("button", {
      name: new RegExp(`^${escaped}`),
    }),
  );
  if (!match) throw new Error(`No profile row named ${name}`);
  return match;
}

function openMenu(name: string) {
  fireEvent.click(
    screen.getByRole("button", { name: `More actions for ${name}` }),
  );
  return screen.getByRole("menu");
}

function renderSection(
  initial: ProfileSettings = profiles(),
  extras: Partial<Parameters<typeof ProfilesSection>[0]> = {},
) {
  return render(
    <ProfilesSection initial={initial} capabilities={CAPS} {...extras} />,
  );
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  state.updateProfiles.mockReset();
  state.updateProfiles.mockImplementation(async (body: ProfileSettings) =>
    structuredClone(body),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("ProfilesSection", () => {
  it("lists the profiles with their summary and default, and edits the selected one", () => {
    renderSection(
      profiles(
        [
          custom("recap", "Recap", {
            outputs: { clips: true, highlights: true },
            caption_style: "bold",
          }),
        ],
        "recap",
      ),
    );

    expect(
      within(row("Recap")).getByText(
        "Clips + highlights · Split facecam · Bold captions · Auto",
      ),
    ).toBeTruthy();
    expect(within(row("Recap")).getByText("Default")).toBeTruthy();
    expect(within(row("Clips")).queryByText("Default")).toBeNull();
    expect(
      within(row("Highlights")).getByText("Classic captions · Auto"),
    ).toBeTruthy();

    const selected = within(row("Recap")).getByRole("button", {
      name: /^Recap/,
    });
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("region", { name: "Recap options" })).toBeTruthy();

    fireEvent.click(
      within(row("Highlights")).getByRole("button", { name: /^Highlights/ }),
    );
    expect(
      screen.getByRole("region", { name: "Highlights options" }),
    ).toBeTruthy();
    expect(
      within(row("Highlights"))
        .getByRole("button", { name: /^Highlights/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(selected.getAttribute("aria-pressed")).toBe("false");
  });

  it("renames a profile from its menu with Enter, and keeps the old name on Escape", async () => {
    renderSection();

    fireEvent.click(
      within(openMenu("Clips + highlights")).getByRole("menuitem", {
        name: "Rename",
      }),
    );
    const field = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Profile name",
    });
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Clips + highlights");
    fireEvent.change(field, { target: { value: "Nope" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(row("Clips + highlights")).toBeTruthy();
    expect(state.updateProfiles).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(row("Clips + highlights")).getByRole("button", {
          name: /^Clips \+ highlights/,
        }),
      ),
    );

    fireEvent.click(
      within(openMenu("Clips + highlights")).getByRole("menuitem", {
        name: "Rename",
      }),
    );
    const again = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Profile name",
    });
    fireEvent.change(again, { target: { value: "  Recaps  " } });
    fireEvent.keyDown(again, { key: "Enter" });

    await waitFor(() => expect(state.updateProfiles).toHaveBeenCalledTimes(1));
    expect(lastSaved().profiles[1]).toMatchObject({
      profile_id: "clips_highlights",
      name: "Recaps",
      builtin: true,
    });
    expect(row("Recaps")).toBeTruthy();
    expect(
      within(row("Recaps")).getByRole("button", { name: /^Recaps/ }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(row("Recaps")).getByRole("button", { name: /^Recaps/ }),
      ),
    );
  });

  it("creates a profile, names it and makes it the default", async () => {
    renderSection();

    fireEvent.click(screen.getByRole("button", { name: "New profile" }));
    const field = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Profile name",
    });
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("New profile");
    fireEvent.change(field, { target: { value: "Stream recap" } });
    fireEvent.keyDown(field, { key: "Enter" });

    await waitFor(() =>
      expect(lastSaved().profiles.map((p) => p.name)).toEqual([
        "Clips",
        "Clips + highlights",
        "Highlights",
        "Stream recap",
      ]),
    );
    const created = lastSaved().profiles[3];
    expect(created.builtin).toBe(false);
    expect(
      screen.getByRole("region", { name: "Stream recap options" }),
    ).toBeTruthy();

    fireEvent.click(
      within(openMenu("Stream recap")).getByRole("menuitem", {
        name: "Make default",
      }),
    );
    await waitFor(() =>
      expect(lastSaved().default_profile_id).toBe(created.profile_id),
    );
    expect(within(row("Stream recap")).getByText("Default")).toBeTruthy();
    // A default profile has no "Make default".
    expect(
      within(openMenu("Stream recap")).queryByRole("menuitem", {
        name: "Make default",
      }),
    ).toBeNull();
  });

  it("asks before deleting, and Cancel keeps the profile", () => {
    renderSection(profiles([custom("mine", "Mine")], "mine"));

    fireEvent.click(
      within(openMenu("Mine")).getByRole("menuitem", { name: "Delete" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete “Mine”?" });
    expect(within(dialog).getByText("Clips becomes the default.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(row("Mine")).toBeTruthy();
    expect(state.updateProfiles).not.toHaveBeenCalled();
  });

  it("deletes a custom profile on confirm and moves default and focus", async () => {
    renderSection(profiles([custom("mine", "Mine")], "mine"));

    fireEvent.click(
      within(openMenu("Mine")).getByRole("menuitem", { name: "Delete" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete “Mine”?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(state.updateProfiles).toHaveBeenCalledTimes(1));
    expect(lastSaved().profiles.map((p) => p.profile_id)).toEqual([
      "clips",
      "clips_highlights",
      "highlights",
    ]);
    expect(lastSaved().default_profile_id).toBe("clips");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(row("Clips")).getByText("Default")).toBeTruthy();
    // Focus returns to the row before the deleted one.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(row("Highlights")).getByRole("button", { name: /^Highlights/ }),
      ),
    );
  });

  it("doesn't delete built-ins and shows no Make default on the default", () => {
    renderSection();

    const menu = openMenu("Clips");
    expect(
      within(menu)
        .getByRole("menuitem", { name: "Delete" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      within(menu).getByText("Built-in profiles can't be deleted."),
    ).toBeTruthy();
    expect(
      within(menu).queryByRole("menuitem", { name: "Make default" }),
    ).toBeNull();
  });

  it("stops at eight profiles and explains the limit beside New profile and Duplicate", () => {
    renderSection(
      profiles(["a", "b", "c", "d", "e"].map((id) => custom(id, `Mine ${id}`))),
    );

    const add = screen.getByRole("button", { name: "New profile" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    const note = screen.getByText("You can have up to 8 profiles.");
    expect(add.getAttribute("aria-describedby")).toBe(note.id);
    fireEvent.click(add);
    expect(screen.queryByRole("textbox", { name: "Profile name" })).toBeNull();

    const menu = openMenu("Highlights");
    expect(
      within(menu)
        .getByRole("menuitem", { name: "Duplicate" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      within(menu).getByText("You can have up to 8 profiles."),
    ).toBeTruthy();
    expect(state.updateProfiles).not.toHaveBeenCalled();
  });

  it("keeps edits when a save fails and saves them on Try again", async () => {
    state.updateProfiles.mockRejectedValueOnce(
      new TypeError("Failed to fetch"),
    );
    renderSection();

    const highlights = within(screen.getByTestId("profile-editor")).getByRole(
      "switch",
      { name: "Highlights video" },
    );
    fireEvent.click(highlights);
    expect(state.updateProfiles).not.toHaveBeenCalled();

    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);
    expect(alert.textContent).toContain("Changes not saved.");
    expect(alert.textContent).toContain("Can't reach the server.");
    expect(highlights.getAttribute("aria-checked")).toBe("true");
    expect(
      within(row("Clips")).getByText(
        "Clips + highlights · Split facecam · Classic captions · Auto",
      ),
    ).toBeTruthy();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Saved", {}, SAVE_WAIT)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(state.updateProfiles).toHaveBeenCalledTimes(2);
    expect(lastSaved().profiles[0].outputs.highlights).toBe(true);
  });

  it("brings back unsaved edits from the last visit with Try again", async () => {
    const unsaved = profiles();
    unsaved.profiles[0] = {
      ...unsaved.profiles[0],
      outputs: { clips: true, highlights: true },
    };
    renderSection(profiles(), {
      unsaved: { settings: unsaved, message: "Can't reach the server." },
    });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Changes not saved.");
    expect(alert.textContent).toContain("Can't reach the server.");
    expect(
      within(screen.getByTestId("profile-editor"))
        .getByRole("switch", { name: "Highlights video" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Saved", {}, SAVE_WAIT)).toBeTruthy();
    expect(state.updateProfiles).toHaveBeenCalledTimes(1);
    expect(lastSaved().profiles[0].outputs.highlights).toBe(true);
  });

  it("labels sample profiles as browser-only and puts the editor under the selected row on a narrow screen", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    renderSection(profiles([custom("recap", "Recap")], "recap"), {
      sample: true,
    });

    expect(screen.getByTestId("sample-profiles-note").textContent).toBe(
      "Saved in this browser only",
    );
    expect(within(row("Recap")).getByTestId("profile-editor")).toBeTruthy();

    fireEvent.click(
      within(row("Clips")).getByRole("button", { name: /^Clips/ }),
    );
    expect(within(row("Clips")).getByTestId("profile-editor")).toBeTruthy();
    expect(
      within(row("Clips"))
        .getByRole("button", { name: /^Clips/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
