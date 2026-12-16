import { expect, test, type Locator, type Page } from "@playwright/test";

import { settingsPage, startPage } from "./selectors";

/** Requests can be failed on purpose only against a real backend (the browser mock has none). */
const BACKEND = Boolean(process.env.E2E_API_ORIGIN?.trim());
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 375, height: 812 };

async function imageRatio(picture: Locator) {
  return picture.evaluate((element: HTMLImageElement) =>
    element.naturalHeight ? element.naturalWidth / element.naturalHeight : 0,
  );
}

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

test("the layouts show their example pictures and say what each one does", async ({
  page,
}) => {
  const settings = settingsPage(page);
  for (const viewport of [DESKTOP, PHONE]) {
    await page.setViewportSize(viewport);
    await page.goto("/settings");
    await expect(settings.layouts).toBeVisible();
    const options = settings.layouts.getByRole("radio");
    await expect(options).toHaveCount(4);
    const pictures = settings.layouts.locator("img");
    await expect(pictures).toHaveCount(4);
    for (const picture of await pictures.all()) {
      await expect.poll(() => imageRatio(picture)).toBeCloseTo(9 / 16, 2);
    }
    const fill = settings.layouts.getByRole("radio", { name: /^fill$/i });
    await expect(fill).toHaveAccessibleDescription(
      "Zooms into the middle to fill the screen",
    );
    if (viewport === PHONE) {
      // One line under the pictures, for the selected layout; nothing wider than the screen.
      await fill.click();
      await expect(
        settings.editor.getByTestId("picker-description"),
      ).toHaveText("Zooms into the middle to fill the screen");
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    } else {
      const source = settings.editor.getByAltText(
        /^a drawn example of a game stream/i,
      );
      await expect.poll(() => imageRatio(source)).toBeCloseTo(16 / 9, 2);
      await expect(
        settings.layouts.getByText("The whole stream on a blurred backdrop"),
      ).toBeVisible();
    }
  }
});

test("settings fills its page column, starting at the column's left edge", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const settings = settingsPage(page);
  await page.goto("/settings");
  await expect(settings.profiles).toBeVisible();
  const main = (await page.locator("#main-content").boundingBox())!;
  // A wide column beside the sidebar, whatever width the other pages use.
  expect(main.width).toBeGreaterThanOrEqual(DESKTOP.width * 0.75);
  // The groups' column starts at the column's left edge, the groups beside it.
  const groups = page.getByRole("navigation", { name: "Settings groups" });
  const column = (await groups.boundingBox())!;
  expect(column.x).toBeCloseTo(main.x, 0);
  const heading = (await page
    .getByRole("heading", { name: /^profiles$/i })
    .boundingBox())!;
  expect(heading.x).toBeGreaterThan(column.x + column.width);

  // Help is one click away, and the column stays in view as the page scrolls.
  await groups.getByRole("link", { name: "Help", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Help", exact: true }).getByRole("link", {
      name: /How it works/,
    }),
  ).toBeInViewport();
  await expect(groups).toBeInViewport();
  await expect(groups.getByRole("link", { name: "Help", exact: true })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await page.evaluate(() => window.scrollTo(0, 0));
  // The editor beside the list reaches the column's right edge: no narrow block on the left.
  const editor = (await settings.editor.boundingBox())!;
  expect(editor.x + editor.width).toBeGreaterThanOrEqual(
    main.x + main.width - 1,
  );

  // Each profile's summary shows in full (it wraps rather than being cut off).
  for (const row of await settings.rows.all()) {
    const cut = await row
      .getByRole("button")
      .first()
      .evaluate((button) =>
        [...button.querySelectorAll("span")].some(
          (span) => span.scrollWidth > span.clientWidth + 1,
        ),
      );
    expect(cut).toBe(false);
  }
});

test("settings that can't load say so in the standard words and try again", async ({
  page,
}) => {
  test.skip(!BACKEND, "needs a backend to fail its requests");
  await page.route("**/api/v1/settings", (route) => route.abort());
  await page.goto("/settings");
  await expect(
    page.getByRole("heading", { name: "Couldn't load settings" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Can't reach the server. Check that AutoClipper is running, then try again.",
    ),
  ).toBeVisible();
  await page.unroute("**/api/v1/settings");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(settingsPage(page).profiles).toBeVisible();
});

test("on a phone a failed save doesn't move the list", async ({ page }) => {
  test.skip(!BACKEND, "needs a backend to fail its requests");
  await page.setViewportSize(PHONE);
  const settings = settingsPage(page);
  const name = `${PREFIX} ${Date.now().toString().slice(-6)}`;
  await page.goto("/settings");
  await expect(settings.profiles).toBeVisible();
  await removeLeftovers(page);
  await settings.newProfile.click();
  await settings.nameField.fill(name);
  await settings.nameField.press("Enter");
  await expect(settings.row(name)).toBeVisible();
  await expect(settings.saved).toBeVisible();

  // Saves fail (only this page's), so the edit can't be kept.
  // Where the list sits on the page (not in the viewport: the buttons scroll it into view).
  const listTop = () =>
    settings.profiles.evaluate(
      (list) => list.getBoundingClientRect().top + window.scrollY,
    );
  const before = await listTop();
  await page.route("**/api/v1/profiles", (route) =>
    route.request().method() === "GET" ? route.fallback() : route.abort(),
  );
  await settings.editor
    .getByRole("switch", { name: /^highlights video$/i })
    .click();
  const failure = page
    .getByRole("alert")
    .filter({ hasText: "Changes not saved." });
  await expect(failure).toBeVisible();
  await expect(failure).toContainText("Can't reach the server.");
  expect(await listTop()).toBe(before);

  // Try again saves it once the server answers.
  await page.unroute("**/api/v1/profiles");
  await failure.getByRole("button", { name: "Try again" }).click();
  await expect(settings.saved).toBeVisible();
  expect(await listTop()).toBe(before);

  await settings.actions(name).click();
  await page.getByRole("menuitem", { name: /^delete$/i }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^delete$/i })
    .click();
  await expect(settings.row(name)).toHaveCount(0);
});
