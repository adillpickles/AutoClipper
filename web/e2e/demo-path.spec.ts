import { expect, test } from "@playwright/test";

import { findMoments, freshVodUrl, openSetup } from "./flows";
import {
  appNav,
  channelsPage,
  EDITOR_URL,
  RESULTS_URL,
  editorPage,
  highlightsDialog,
  readMomentCount,
  resultsPage,
  setupPage,
  startPage,
} from "./selectors";

// The demo path from the README: start → setup → the job's page (its progress while it runs,
// then the clips) → clip pop-up → highlights → clip editor → start again.

test("demo path: set up, analyze, review clips, open highlights, edit a clip, start again", async ({
  page,
}) => {
  await page.goto("/");
  // Any VOD ID runs the mock's example analysis; a new one per run keeps a reused finished job
  // (from another test or an earlier run against the same backend) out of the way.
  const vod = freshVodUrl();
  // Find moments opens the new job's page (#306), not the library.
  const first = await findMoments(page, vod);
  expect(first.reused).toBe(false);

  // The job's page is its results page (#264): progress while it runs, then the clips.
  await expect(page).toHaveURL(RESULTS_URL);
  const resultsUrl = page.url();
  const results = resultsPage(page);
  await expect(results.count).toBeVisible({ timeout: 90_000 });

  // Results: one clip tile per moment.
  const momentCount = await readMomentCount(page);
  expect(momentCount).toBeGreaterThan(0);
  await expect(results.editLinks).toHaveCount(momentCount);

  // The clip pop-up: opens from a tile, keeps its clip in the URL, steps with the arrow keys
  // and closes with Escape, or with Back without leaving the results.
  await results.openClip(1).click();
  await expect(results.clipDialog).toBeVisible();
  await expect(page).toHaveURL(/\?clip=/);
  const firstClip = new URL(page.url()).searchParams.get("clip");
  if (momentCount > 1) {
    await page.keyboard.press("ArrowDown");
    await expect
      .poll(() => new URL(page.url()).searchParams.get("clip"))
      .not.toBe(firstClip);
  }
  await page.keyboard.press("Escape");
  await expect(results.clipDialog).toBeHidden();
  await expect(page).toHaveURL(RESULTS_URL);
  await results.openClip(1).click();
  await expect(results.clipDialog).toBeVisible();
  await page.goBack();
  await expect(results.clipDialog).toBeHidden();
  await expect(page).toHaveURL(RESULTS_URL);

  // The highlights dialog opens with every moment listed, and closes again.
  await results.openHighlights.click();
  const highlights = highlightsDialog(page);
  await expect(highlights.dialog).toBeVisible();
  await expect(highlights.momentCheckboxes).toHaveCount(momentCount);
  await highlights.close.click();
  await expect(highlights.dialog).toBeHidden();

  // Clip editor for the top clip, then back to the results.
  await results.editClip(1).click();
  await page.waitForURL(EDITOR_URL);
  const editor = editorPage(page);
  await expect(editor.title).toBeVisible();
  // The editor is a focus page: no sidebar.
  await expect(appNav(page).nav).toHaveCount(0);
  // The timeline under the canvas: its filmstrip settles (frames, or a note why there are
  // none), and the trim handles unlock once the export limits arrive.
  await expect(editor.timeline).toBeVisible();
  await expect(editor.filmstrip).toHaveAttribute(
    "data-status",
    /^(ready|unavailable)$/,
    { timeout: 30_000 },
  );
  await expect(editor.trimEnd).not.toHaveAttribute("aria-disabled", "true");
  // Trim from the keyboard: Shift+← moves the end a second earlier; Reset puts it back.
  const clipEnd = await editor.trimEnd.getAttribute("aria-valuenow");
  await editor.trimEnd.focus();
  await page.keyboard.press("Shift+ArrowLeft");
  await expect
    .poll(async () =>
      Number(await editor.trimEnd.getAttribute("aria-valuenow")),
    )
    .toBeLessThan(Number(clipEnd));
  await editor.reset.click();
  await expect(editor.trimEnd).toHaveAttribute("aria-valuenow", clipEnd ?? "");
  // On a phone the editor, timeline included, never makes the page wider than the screen.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(editor.timeline).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
  await page.setViewportSize({ width: 1280, height: 720 });
  // The canvas previews the layout picked in the toolbar, and crop mode shows the whole source
  // frame with the layout's boxes (Split facecam: gameplay and facecam).
  await expect(editor.canvas).toBeVisible();
  await editor.layout.click();
  await editor.layoutOption(/^fill$/i).click();
  await expect(editor.canvas).toHaveAttribute("data-layout", "center_crop");
  await editor.layout.click();
  await editor.layoutOption(/^split facecam$/i).click();
  await expect(editor.canvas).toHaveAttribute("data-layout", "stacked");
  await editor.crop.click();
  await expect(editor.cropFrame).toBeVisible();
  await expect(editor.cropBoxes).toHaveCount(2);
  await editor.crop.click();
  await expect(editor.cropFrame).toHaveCount(0);
  await expect(editor.exportButton).toBeEnabled();
  // Back to the results, which open this clip's pop-up (`?clip=`); Escape closes it.
  await editor.backToClips.click();
  await page.waitForURL(
    (url) =>
      url.pathname === new URL(resultsUrl).pathname &&
      url.searchParams.get("clip") === firstClip,
  );
  await expect(results.clipDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(results.clipDialog).toBeHidden();
  await expect(results.editLinks).toHaveCount(momentCount);

  // Back on the start page the form works again without a reload (regression for #184) and
  // starts empty, not with the last analysis's link. The analysis is in Recent.
  await appNav(page).home.click();
  await page.waitForURL((url) => url.pathname === "/");
  const start = startPage(page);
  await expect(start.vodInput).toBeEnabled();
  await expect(start.vodInput).toHaveValue("");
  await expect(start.recent).toBeVisible();
  await expect(
    start.recent.getByRole("link", { name: /.+/ }).first(),
  ).toHaveAttribute("href", /^\/jobs\/[^/]+\/results$/);

  // The setup page says the VOD was analyzed before. The same VOD with the same options opens
  // the finished analysis (api-contract.md § 3.1), marked as reused for the results page.
  await openSetup(page, vod);
  const setup = setupPage(page);
  await expect(setup.analyzedBefore).toBeVisible();
  await expect(
    setup.analyzedBefore.getByRole("link", { name: /open previous results/i }),
  ).toHaveAttribute("href", new URL(resultsUrl).pathname);
  await setup.findMoments.click();
  await page.waitForURL((url) => url.searchParams.get("reused") === "1");
  expect(new URL(page.url()).pathname).toBe(new URL(resultsUrl).pathname);

  // Back on the setup page, Re-analyze starts a new analysis and opens its page.
  await page.goBack();
  await page.waitForURL(/\/new\?/);
  await setup.reanalyze.click();
  await page.waitForURL(
    (url) =>
      RESULTS_URL.test(url.pathname) &&
      url.pathname !== new URL(resultsUrl).pathname,
  );
  expect(new URL(page.url()).searchParams.has("reused")).toBe(false);
});

test("the start page's one box tracks a channel link", async ({ page }) => {
  await page.goto("/");
  const start = startPage(page);
  await start.vodInput.fill("https://www.twitch.tv/user_001");
  await expect(start.submit).toHaveAccessibleName(/track channel/i);
  await expect(
    page.getByText(/tracks user_001 on the channels page/i),
  ).toBeVisible();
  await start.vodInput.press("Enter");
  // The Channels page tracks it and drops the flag from the URL.
  await page.waitForURL(/\/channels\?channel=user_001$/);
  await expect(channelsPage(page).channel(/user_001/i)).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("browser back leaves the start and setup pages usable (#184)", async ({
  page,
}) => {
  await page.goto("/");
  await openSetup(page, freshVodUrl());

  // Back to the start page: the form isn't stuck looking the VOD up.
  await page.goBack();
  await page.waitForURL((url) => url.pathname === "/");
  const start = startPage(page);
  await expect(start.vodInput).toBeEnabled();
  await expect(start.submit).toBeEnabled();
  await start.submit.click();
  await page.waitForURL(/\/new\?/);

  // Submit, then back from the job's page: "Find moments" works again.
  const setup = setupPage(page);
  await setup.findMoments.click();
  await page.waitForURL((url) => RESULTS_URL.test(url.pathname));
  await page.goBack();
  await page.waitForURL(/\/new\?/);
  await expect(setup.findMoments).toBeEnabled();
});

test("the setup page's options and the phone layout", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await openSetup(page, freshVodUrl());
  const setup = setupPage(page);

  // Keyboard on the range handles, with a visible focus ring.
  await page.keyboard.press("Shift");
  await setup.rangeStart.focus();
  await expect(setup.rangeStart).toHaveCSS("outline-style", "solid");
  await expect(setup.rangeStart).toHaveCSS("outline-width", "2px");
  await page.keyboard.press("PageUp");
  await expect(setup.rangeStart).toHaveAttribute("aria-valuenow", "60");

  // The start and end times are fields in step with the handles; Enter on a handle focuses its
  // field, and Enter there applies the time (h:mm:ss, mm:ss or seconds).
  await expect(setup.rangeStartField).toHaveValue("0:01:00");
  await setup.rangeEnd.focus();
  await page.keyboard.press("Enter");
  await expect(setup.rangeEndField).toBeFocused();
  await setup.rangeEndField.fill("4:00");
  await page.keyboard.press("Enter");
  await expect(setup.rangeEnd).toHaveAttribute("aria-valuenow", "240");
  await expect(setup.rangeEndField).toHaveValue("0:04:00");
  await setup.rangeStartField.fill("90");
  await setup.rangeStartField.blur();
  await expect(setup.rangeStart).toHaveAttribute("aria-valuenow", "90");

  // The options are folded under Customise; opened, the layouts are thumbnails.
  await expect(setup.customise).toBeHidden();
  await setup.customiseToggle.click();
  await expect(setup.customise).toBeVisible();
  // "Gameplay" until the Settings lane renames it "Full frame" (#319).
  await setup.layouts
    .getByRole("radio", { name: /gameplay|full frame/i })
    .click();
  await expect(setup.customiseToggle).toHaveAccessibleName(
    /gameplay|full frame/i,
  );
  await expectNoSidewaysScroll(page);

  // On a phone the button lives in a bar stuck to the bottom.
  await expect(setup.mobileBar).toBeVisible();
  await expect(setup.findMoments).toHaveCount(1);
  await setup.findMoments.click();
  await page.waitForURL((url) => RESULTS_URL.test(url.pathname));
});

test("the start page fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const start = startPage(page);
  await expect(start.vodInput).toBeVisible();
  // The three built-in options fit side by side.
  const presets = await start.presets.boundingBox();
  expect(presets && presets.x >= 0 && presets.x + presets.width <= 375).toBe(
    true,
  );
  await expectNoSidewaysScroll(page);
});

async function expectNoSidewaysScroll(page: import("@playwright/test").Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
}
