import { expect, test, type Page } from "@playwright/test";

import { freshVodUrl, highlightedJobId, startAnalysis } from "./flows";
import { RESULTS_URL } from "./selectors/urls";
import { resultsPage } from "./selectors/results";

// The results page and its clip pop-up (#308): the VOD named once with Re-analyze on the page,
// a pop-up that is one card centred on the screen (the whole screen on a phone) with round
// actions and no words, and a page that opens on its clips rather than the timeline.

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 375, height: 812 };

async function openFinishedResults(page: Page): Promise<string> {
  await page.goto("/");
  expect(await startAnalysis(page, freshVodUrl())).toBe("library");
  await page.goto(`/jobs/${highlightedJobId(page)}`);
  await page.waitForURL(RESULTS_URL);
  await expect(resultsPage(page).count).toBeVisible({ timeout: 90_000 });
  return page.url();
}

test("the results page names the VOD once and opens each clip in one centred card", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const url = await openFinishedResults(page);
  const results = resultsPage(page);

  // The title is the page's heading; the top bar only leads back to the Library.
  const title = (await results.vodTitle.textContent())?.trim() ?? "";
  expect(title.length).toBeGreaterThan(0);
  await expect(results.backToLibrary).toBeVisible();
  await expect(page.getByRole("banner")).not.toContainText(title);
  // Re-analyze is on the page, one click away (with a confirmation).
  await expect(results.reanalyze).toBeVisible();
  await results.reanalyze.click();
  const confirm = page.getByRole("dialog", {
    name: /analyze this (vod|video) again/i,
  });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: /^cancel$/i }).click();
  await expect(confirm).toBeHidden();

  // The pop-up: one card, centred on the screen, with round actions and no words.
  await results.openClip(1).click();
  const dialog = results.clipDialog;
  await expect(dialog).toBeVisible();
  await expectCentred(page, DESKTOP);
  await expect(results.clipActions).toBeVisible();
  // Download, Share and "Edit clip" say what they do.
  await expect(results.clipActions).toContainText("Download");
  await expect(results.clipActions).toContainText("Edit clip");
  await expect(
    results.clipActions.getByRole("link", { name: /^edit clip 1$/i }),
  ).toBeVisible();
  await expect(dialog.getByRole("list", { name: /^grades$/i })).toBeVisible();
  await expect(
    dialog.getByRole("list", { name: /^grades$/i }).getByRole("listitem"),
  ).toHaveCount(3);
  // Tab from Details reaches the actions (the focus trap lets it through). They say what
  // they do, so there's no tooltip to close first: one Escape closes the pop-up.
  await dialog.locator("summary").focus();
  await page.keyboard.press("Tab");
  await expect(results.clipActions.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // On a phone it fills the screen, and the page never scrolls sideways.
  await page.setViewportSize(PHONE);
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
  await results.openClip(1).click();
  await expect(dialog).toBeVisible();
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box && [box.x, box.y, box.width, box.height].map(Math.round);
    })
    .toEqual([0, 0, PHONE.width, PHONE.height]);
  await expect(results.clipActions).toBeInViewport();
  // With an action focused, the first Escape closes the pop-up.
  await dialog.locator("summary").focus();
  await page.keyboard.press("Tab");
  await expect(results.clipActions.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(page.url()).toBe(url);
});

test("a results page opens on its clips, never on the timeline", async ({
  page,
}) => {
  await openFinishedResults(page);
  const results = resultsPage(page);

  await results.view(/^timeline$/i).click();
  await expect(results.view(/^timeline$/i)).toBeChecked();
  await page.reload();
  await expect(results.count).toBeVisible({ timeout: 90_000 });
  await expect(results.view(/^grid$/i)).toBeChecked();

  // Grid or list is remembered.
  await results.view(/^list$/i).click();
  await page.reload();
  await expect(results.count).toBeVisible({ timeout: 90_000 });
  await expect(results.view(/^list$/i)).toBeChecked();
});

/** The dialog's card sits in the middle of the window (within a pixel). */
async function expectCentred(
  page: Page,
  viewport: { width: number; height: number },
) {
  await expect
    .poll(async () => {
      const box = await page.getByRole("dialog").boundingBox();
      if (!box) return null;
      return [
        Math.round(box.x + box.width / 2 - viewport.width / 2),
        Math.round(box.y + box.height / 2 - viewport.height / 2),
      ].map((offset) => Math.abs(offset) <= 1);
    })
    .toEqual([true, true]);
}
