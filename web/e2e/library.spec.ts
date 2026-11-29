import { expect, test } from "@playwright/test";

import { freshVodUrl, startAnalysis, vodIdOf } from "./flows";
import { appNav, libraryPage } from "./selectors";

test("library page loads", async ({ page }) => {
  await page.goto("/library");
  const library = libraryPage(page);
  await expect(library.heading).toBeVisible();
  await expect(library.search).toBeVisible();
});

test("library lists a VOD after it is submitted", async ({ page }) => {
  await page.goto("/");
  const vod = freshVodUrl();
  // Find moments on the setup page opens the library with the new job.
  expect(await startAnalysis(page, vod)).toBe("library");
  const library = libraryPage(page);
  await expect(library.heading).toBeVisible();
  await expect(library.jobs).toContainText(vodIdOf(vod));

  // The sidebar's Library link shows the same list.
  await appNav(page).library.click();
  await page.waitForURL(
    (url) => url.pathname === "/library" && url.search === "",
  );
  await expect(library.jobs).toContainText(vodIdOf(vod));
});
