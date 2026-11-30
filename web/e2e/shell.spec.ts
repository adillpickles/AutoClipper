import { expect, test } from "@playwright/test";

import { freshVodUrl, openSetup, startAnalysis } from "./flows";
import { appNav, setupPage, shell } from "./selectors";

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

test("the mock-data status is no Tab stop, and a dot on a phone's focus page", async ({
  page,
}) => {
  await page.goto("/library");
  const top = shell(page);
  await expect(top.mockData).toBeVisible();
  await expect(top.mockDataChip).toBeVisible();
  await expect(top.mockData.locator("[tabindex]")).toHaveCount(0);
  await expect(top.mockData).not.toHaveAttribute("tabindex", /.*/);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await openSetup(page, freshVodUrl());
  await expect(top.mockData).toBeVisible();
  await expect(top.mockDataChip).toBeHidden();
  // The title keeps its room.
  const title = await setupPage(page).title.boundingBox();
  expect(title?.width ?? 0).toBeGreaterThan(150);
});

test("a page kept after navigation gives up the skip link's target", async ({
  page,
}) => {
  await page.goto("/");
  const top = shell(page);
  await expect(top.mainContentIds).toHaveCount(1);
  await openSetup(page, freshVodUrl());
  await expect(top.mainContentIds).toHaveCount(1);

  // Back to the start page: the setup page stays mounted, hidden, without the id, and
  // without a "can't be analyzed" for the start page's URL.
  await page.goBack();
  await page.waitForURL((url) => url.pathname === "/");
  await expect(top.mainContentIds).toHaveCount(1);
  await expect(page.getByText(/can't be analyzed/i)).toHaveCount(0);

  // The skip link lands on the page on screen.
  await top.skipLink.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
});
