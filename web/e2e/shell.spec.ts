import { expect, test } from "@playwright/test";

import { freshVodUrl, startAnalysis } from "./flows";
import { appNav } from "./selectors";

// The app shell (#258): the sidebar remembers its state, and below 768px it's a drawer.

test("the sidebar starts collapsed and remembers being expanded", async ({
  page,
}) => {
  await page.goto("/library");
  const nav = appNav(page);
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-sidebar", "collapsed");
  await expect(nav.expand).toBeVisible();

  await nav.expand.click();
  await expect(html).toHaveAttribute("data-sidebar", "expanded");
  await expect(nav.collapse).toBeVisible();

  // The choice survives a reload, from the first paint.
  await page.reload();
  await expect(html).toHaveAttribute("data-sidebar", "expanded");
  await expect(nav.collapse).toBeVisible();

  // Keyboard: the toggle works with Enter and keeps focus both ways.
  await nav.collapse.focus();
  await page.keyboard.press("Enter");
  await expect(html).toHaveAttribute("data-sidebar", "collapsed");
  await expect(nav.expand).toBeVisible();
  await expect(nav.expand).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(html).toHaveAttribute("data-sidebar", "expanded");
  await expect(nav.collapse).toBeFocused();
});

test("the sidebar shows a new analysis right away", async ({ page }) => {
  await page.goto("/");
  // A VOD no other test submits: a reused finished job never shows as running.
  await startAnalysis(page, freshVodUrl());
  // Refreshed by the job being created and by the navigation, not the 10 s poll.
  await expect(
    appNav(page).nav.getByRole("link", { name: /\d+ (running|queued)/ }),
  ).toBeVisible({ timeout: 3_000 });
});

test("on a phone the sidebar is a drawer from the top bar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await expect(appNav(page).nav).toBeHidden();

  await page.getByRole("button", { name: /open navigation/i }).click();
  const drawer = page.getByRole("dialog", { name: /navigation/i });
  await expect(drawer).toBeVisible();
  await drawer.getByRole("link", { name: /^channels$/i }).click();
  await page.waitForURL((url) => url.pathname === "/channels");
  await expect(drawer).toBeHidden();
});
