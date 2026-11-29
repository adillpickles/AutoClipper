import { expect, test } from "@playwright/test";

import { freshVodUrl, startAnalysis, vodIdOf } from "./flows";
import { appNav, libraryPage } from "./selectors";

test("library page loads", async ({ page }) => {
  await page.goto("/library");
  const library = libraryPage(page);
  // In browser mock mode each test starts with an empty library: the empty state and its one
  // button. The backend variant shares one server, so other tests' jobs may already be listed.
  await expect(library.emptyState.or(library.search)).toBeVisible();
  if (await library.emptyState.isVisible()) {
    await expect(library.analyzeVod).toHaveAttribute("href", "/");
  }
});

test("library lists a VOD after it is submitted", async ({ page }) => {
  await page.goto("/");
  const vod = freshVodUrl();
  const videoId = vodIdOf(vod);
  // Find moments on the setup page opens the library with the new job.
  expect(await startAnalysis(page, vod)).toBe("library");
  const library = libraryPage(page);
  await expect(library.search).toBeVisible();
  const tile = library.job(videoId);
  await expect(tile).toBeVisible();

  // The sidebar's Library link shows the same list.
  await appNav(page).library.click();
  await page.waitForURL(
    (url) => url.pathname === "/library" && url.search === "",
  );
  await expect(tile).toBeVisible();
  // Screen readers hear the status the cover draws, as the link's description.
  await expect(library.open(tile)).toHaveAccessibleDescription(
    /^(running|queued|done)/i,
  );

  // The ⋯ menu's Details show the VOD ID.
  await tile.hover();
  await library.moreActions(tile).click();
  await library.menuItem(/details/i).click();
  await expect(library.details).toContainText(videoId);
  await page.keyboard.press("Escape");
  await expect(library.details).toBeHidden();

  // The other views: compact rows, then channel cards that narrow the gallery.
  await library.view(/^all$/i).click();
  await expect(library.job(videoId)).toBeVisible();
  await library.view(/by channel/i).click();
  await library.channels.getByRole("button").first().click();
  await expect(library.removeChannel).toBeVisible();
  await expect(library.job(videoId)).toBeVisible();
  await expect(page).toHaveURL(/[?&]channel=/);

  // Status filters live in the URL, next to the channel.
  await library.status(/failed/i).click();
  await expect(page).toHaveURL(/[?&]state=failed/);
  await expect(page).toHaveURL(/[?&]channel=/);
  await expect(library.noMatches).toBeVisible();
});
