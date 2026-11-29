import { expect, test, type Page } from "@playwright/test";

import { settingsPage, startPage } from "./selectors";

// Settings (#270): profiles saved there are the start page's presets. Tests run in parallel
// against one backend in the E2E_API_ORIGIN variant, so this only adds and removes its own
// profile and never changes the built-ins or the default, which the other specs rely on.

const PREFIX = "E2E profile";

/** Delete profiles an earlier, interrupted run left behind (the list holds at most 8). */
async function removeLeftovers(page: Page) {
  const settings = settingsPage(page);
  for (;;) {
    const leftover = settings.rows.filter({ hasText: PREFIX }).first();
    if ((await leftover.count()) === 0) return;
    const name = (await leftover.getByRole("button").first().textContent())
      ?.match(new RegExp(`${PREFIX} \\d+`))
      ?.at(0);
    if (!name) return;
    await settings.actions(name).click();
    await page.getByRole("menuitem", { name: /^delete$/i }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /^delete$/i })
      .click();
    await expect(settings.row(name)).toHaveCount(0);
  }
}

test("a profile made in settings is kept and offered on the start page", async ({
  page,
}) => {
  const settings = settingsPage(page);
  const name = `${PREFIX} ${Date.now().toString().slice(-6)}`;

  await page.goto("/settings");
  await expect(settings.profiles).toBeVisible();
  await removeLeftovers(page);

  // Create it, name it and change its options; it saves by itself.
  await settings.newProfile.click();
  await settings.nameField.fill(name);
  await settings.nameField.press("Enter");
  await expect(settings.row(name)).toBeVisible();
  const editor = settings.editor;
  await expect(editor.getByRole("heading", { name })).toBeVisible();
  await editor.getByRole("switch", { name: /^highlights video$/i }).click();
  // Layouts both server variants render (captions may be off on a server without them).
  await editor.getByRole("radio", { name: /^fill$/i }).click();
  await editor.getByRole("button", { name: /^clip length/i }).click();
  await page.getByRole("menuitemradio", { name: /^long/i }).click();
  await expect(settings.saved).toBeVisible();

  // Kept across a reload.
  await page.reload();
  await expect(
    settings.row(name).getByText(/^Clips \+ highlights · Fill · .+ · Long$/),
  ).toBeVisible();

  // An edit made just before a reload is kept too: it's saved as the page unloads (with
  // `keepalive`, so the browser doesn't cancel it). The reloaded page may read the list before
  // that save lands, so look again until it shows. (The reload selected the default again.)
  await settings
    .row(name)
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
  await expect(settings.editor.getByRole("heading", { name })).toBeVisible();
  await settings.editor.getByRole("button", { name: /^clip length/i }).click();
  await page.getByRole("menuitemradio", { name: /^medium/i }).click();
  await page.reload();
  const medium = settings.row(name).getByText(/ · Medium$/);
  await expect(async () => {
    if (!(await medium.isVisible())) await page.reload();
    await expect(medium).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });

  // Offered as a preset on the start page.
  await page.goto("/");
  await expect(
    startPage(page).presets.getByRole("radio", { name }),
  ).toBeVisible();

  // Deleted after a confirmation, and gone after a reload.
  await page.goto("/settings");
  await settings.actions(name).click();
  await page.getByRole("menuitem", { name: /^delete$/i }).click();
  const dialog = page.getByRole("dialog", { name: new RegExp(name) });
  await dialog.getByRole("button", { name: /^delete$/i }).click();
  await expect(settings.row(name)).toHaveCount(0);
  await expect(settings.saved).toBeVisible();
  await page.reload();
  await expect(settings.profiles).toBeVisible();
  await expect(settings.row(name)).toHaveCount(0);
});

test("on a phone the editor opens under the selected profile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/settings");
  const settings = settingsPage(page);
  await expect(settings.profiles).toBeVisible();

  // Scrolled down past the open editor, picking a row below it: the editor above closes, and the
  // row must end up below the 48px sticky top bar, not under it.
  const highlights = settings.row("Highlights");
  const select = highlights.getByRole("button", { name: /^highlights/i });
  await select.evaluate((element) =>
    window.scrollBy(0, element.getBoundingClientRect().top - 300),
  );
  await select.click();
  await expect(highlights.getByTestId("profile-editor")).toBeVisible();
  await expect(settings.editor).toHaveCount(1);
  await expect
    .poll(async () => (await select.boundingBox())?.y ?? -1)
    .toBeGreaterThanOrEqual(48);
  // Nothing is wider than the screen.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(settings.folder).toBeVisible();
});
