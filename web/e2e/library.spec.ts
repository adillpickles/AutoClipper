import { expect, test, type Page } from "@playwright/test";

import { freshVodUrl, startAnalysis, vodIdOf } from "./flows";
import { libraryPage } from "./selectors/library";
import { RESULTS_URL, appNav } from "./selectors";

// The library: every analysis, by channel, as rows or as a gallery, where each one opens its
// job's page and its channel's page, and VODs can be deleted one at a time or cleared.

/** The job a finished "Find moments" made or reused, wherever the flow landed. */
function jobIdOf(page: Page): string {
  const url = new URL(page.url());
  const id =
    url.searchParams.get("highlight") ??
    url.pathname.match(/^\/jobs\/([^/]+)/)?.[1];
  if (!id) throw new Error(`No job in ${page.url()}`);
  return decodeURIComponent(id);
}

/** Analyze `vod` from the start page and return its job's ID. */
async function analyze(page: Page, vod: string): Promise<string> {
  await page.goto("/");
  await startAnalysis(page, vod);
  return jobIdOf(page);
}

/**
 * The mock scenario whose analysis finds no moments (api-contract.md § 11), so it renders no
 * clips and can be deleted as soon as it's done.
 */
const NO_MOMENTS_VOD = "https://www.twitch.tv/videos/9000000006";

test("library page loads, and an empty one leads on", async ({ page }) => {
  await page.goto("/library");
  const library = libraryPage(page);
  // In browser mock mode each test starts with an empty library: the empty state leads to
  // the start page and to Channels. The backend variant shares one server, so other tests'
  // jobs may already be listed.
  await expect(library.emptyState.or(library.search)).toBeVisible();
  if (await library.emptyState.isVisible()) {
    await expect(library.analyzeVod).toHaveAttribute("href", "/");
    await expect(library.trackChannel).toHaveAttribute("href", "/channels");
  }
});

test("every view opens a VOD's job page and its channel's page", async ({
  page,
}) => {
  const vod = freshVodUrl();
  const videoId = vodIdOf(vod);
  const jobId = await analyze(page, vod);
  const results = `/jobs/${jobId}/results`;

  // The sidebar's Library link shows every analysis.
  await appNav(page).library.click();
  await page.waitForURL(
    (url) => url.pathname === "/library" && url.search === "",
  );
  const library = libraryPage(page);
  await expect(library.search).toBeVisible();
  await library.view(/gallery/i).click();
  const tile = library.job(videoId);
  await expect(tile).toBeVisible();
  // The tile opens the job's page (its progress while it runs, then the results), and
  // screen readers hear the status the cover draws, as the link's description.
  await expect(library.open(tile)).toHaveAttribute("href", results);
  await expect(library.open(tile)).toHaveAccessibleDescription(
    /^(running|queued|done)/i,
  );
  // Its channel's name leads to the channel's page.
  await expect(library.channelLink(tile, /user_001/i)).toHaveAttribute(
    "href",
    "/channels?channel=user_001",
  );

  // The ⋯ menu's Details show the VOD ID.
  await tile.hover();
  await library.moreActions(tile).click();
  await library.menuItem(/details/i).click();
  await expect(library.details).toContainText(videoId);
  await page.keyboard.press("Escape");
  await expect(library.details).toBeHidden();

  // All: rows across the page, opening the same page.
  await library.view(/^all$/i).click();
  await expect(library.open(library.job(videoId))).toHaveAttribute(
    "href",
    results,
  );

  // By channel: the channel's heading links to its page, its tiles open their job pages, and
  // "Show all" narrows the library to that channel.
  await library.view(/by channel/i).click();
  await expect(
    library.channelHeading(/user_001/i).getByRole("link"),
  ).toHaveAttribute("href", "/channels?channel=user_001");
  await expect(library.jobById(jobId).first()).toBeAttached();
  await library.showAll(/user_001/).click();
  await expect(library.removeChannel).toBeVisible();
  await expect(page).toHaveURL(/[?&]channel=user_001/);
  await expect(library.job(videoId)).toBeVisible();

  // Status filters live in the URL, next to the channel.
  await library.status(/failed/i).click();
  await expect(page).toHaveURL(/[?&]state=failed/);
  await expect(page).toHaveURL(/[?&]channel=/);
  await expect(library.noMatches).toBeVisible();
  await library.status(/^all/i).click();

  // Clicking the tile opens the job's page.
  await library.open(library.job(videoId)).click();
  await page.waitForURL(RESULTS_URL);
  expect(new URL(page.url()).pathname).toBe(results);
});

test("deletes a VOD from its tile, then clears a view, and both stay gone after a reload", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const library = libraryPage(page);

  // One VOD, deleted from its tile once it's done.
  let jobId = await analyze(page, NO_MOMENTS_VOD);
  await page.goto("/library");
  await library.view(/gallery/i).click();
  await library.search.fill("9000000006");
  let link = library.jobById(jobId).first();
  await expect(link).toBeVisible();
  let tile = library.job("9000000006");
  // Delete comes once the analysis is done (a running one can't be deleted).
  await expect(library.deleteButton(tile)).toBeAttached({ timeout: 90_000 });
  await tile.hover();
  await library.deleteButton(tile).click();
  await expect(library.confirmDialog).toContainText(
    // Before a delete has said whether the server removes the VOD's whole row, the words say
    // what's true either way; after, they name the VOD or the analysis.
    /removes this (vod's analyses|analysis) and (its )?clips from the library/i,
  );
  await library.confirm(/^delete$/i).click();
  await expect(library.confirmDialog).toBeHidden();
  await expect(library.jobById(jobId)).toHaveCount(0);
  await page.reload();
  await expect(library.search.or(library.emptyState)).toBeVisible();
  await expect(library.jobById(jobId)).toHaveCount(0);

  // The same VOD again, cleared with the view narrowed to it by a search, so nothing else in
  // a shared backend is touched.
  jobId = await analyze(page, NO_MOMENTS_VOD);
  await page.goto("/library");
  await library.search.fill("9000000006");
  link = library.jobById(jobId).first();
  await expect(link).toBeVisible();
  tile = library.job("9000000006");
  await expect(library.deleteButton(tile)).toBeAttached({ timeout: 90_000 });
  await library.select.click();
  await expect(library.select).toHaveAttribute("aria-pressed", "true");
  // In select mode the tile toggles its checkbox instead of opening.
  await expect(library.jobById(jobId)).toHaveCount(0);
  await expect(library.selectionBar).toContainText(/0 selected/i);
  // Nothing selected deletes nothing: Select all first, then delete them.
  await expect(
    library.selectionBar.getByRole("button", { name: /^delete$/i }),
  ).toBeDisabled();
  await library.selectionBar
    .getByRole("button", { name: /^select all$/i })
    .click();
  await library.selectionBar
    .getByRole("button", { name: /^(delete \d+|clear all)$/i })
    .click();
  await expect(library.confirmDialog).toBeVisible();
  await library.confirm(/^(delete|clear all)$/i).click();
  await expect(library.confirmDialog).toBeHidden();
  await expect(library.noMatches).toBeVisible();
  await expect(library.selectionBar).toBeHidden();
  await page.reload();
  await expect(library.search.or(library.emptyState)).toBeVisible();
  await expect(library.jobById(jobId)).toHaveCount(0);
});
