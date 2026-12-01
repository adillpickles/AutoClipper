import type { Page } from "@playwright/test";

/** The settings page (#270): the profiles and the output folder. */
export function settingsPage(page: Page) {
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startsWith = (name: string) => new RegExp(`^${escaped(name)}`);
  return {
    profiles: page.getByRole("list", { name: /^profiles$/i }),
    /** A profile's row (its select button's name starts with the profile's name). */
    row: (name: string) =>
      page
        .getByTestId("profile-row")
        .filter({ has: page.getByRole("button", { name: startsWith(name) }) }),
    rows: page.getByTestId("profile-row"),
    /** The ⋯ menu button on a profile's row ("Clips" doesn't match "Clips + highlights"). */
    actions: (name: string) =>
      page.getByRole("button", {
        name: `More actions for ${name}`,
        exact: true,
      }),
    newProfile: page.getByRole("button", { name: /^new profile$/i }),
    nameField: page.getByRole("textbox", { name: /^profile name$/i }),
    editor: page.getByTestId("profile-editor"),
    /** The editor's layout choices: an example picture of each layout, with its name. */
    layouts: page
      .getByTestId("profile-editor")
      .getByRole("radiogroup", { name: /^layout$/i }),
    saved: page.getByRole("status").filter({ hasText: /^saved$/i }),
    folder: page.getByRole("textbox", { name: /^output folder$/i }),
  };
}
