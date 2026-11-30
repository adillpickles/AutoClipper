import { expect, test } from "@playwright/test";

import {
  freshVodUrl,
  highlightedJobId,
  openSetup,
  startAnalysis,
} from "./flows";
import {
  appNav,
  EDITOR_URL,
  LIBRARY_HIGHLIGHT_URL,
  RESULTS_URL,
  editorPage,
  highlightsDialog,
  libraryPage,
  readMomentCount,
  resultsPage,
  setupPage,
  startPage,
} from "./selectors";

// The demo path from the README: start → setup → library → results (with the progress while it
// runs) → clip pop-up → highlights → clip editor.

test("demo path: set up, analyze, review clips, open highlights, edit a clip, start again", async ({
  page,
}) => {
  await page.goto("/");
  // Any VOD ID runs the mock's example analysis; a new one per run keeps a reused finished job
  // (from another test or an earlier run against the same backend) out of the way.
  const vod = freshVodUrl();
  expect(await startAnalysis(page, vod)).toBe("library");

  // Library: the new job is listed. Open that job (not just the newest tile: tests run in
  // parallel against one backend) to follow its progress.
  const library = libraryPage(page);
  await expect(library.jobs).toBeVisible();
  const jobId = highlightedJobId(page);
  await page.goto(`/jobs/${jobId}`);

  // The job's page is its results page (#264): progress while it runs, then the clips.
  await page.waitForURL(RESULTS_URL);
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
  // starts empty, not with the last analysis's link. The same VOD with the same options opens
  // the finished analysis (api-contract.md § 3.1), marked as reused for the results page.
  await appNav(page).home.click();
  await page.waitForURL((url) => url.pathname === "/");
  const start = startPage(page);
  await expect(start.vodInput).toBeEnabled();
  await expect(start.vodInput).toHaveValue("");
  await expect(start.recent).toBeVisible();
  expect(await startAnalysis(page, vod)).toBe("results");
  const reused = new URL(page.url());
  expect(reused.pathname).toBe(new URL(resultsUrl).pathname);
  expect(reused.searchParams.get("reused")).toBe("1");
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

  // Submit, then back from the library: "Find moments" works again.
  const setup = setupPage(page);
  await setup.findMoments.click();
  await page.waitForURL(LIBRARY_HIGHLIGHT_URL);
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

  // The layout picker opens as a popover of thumbnails that fits the screen, and closes on a
  // pick.
  await setup.layout.click();
  await expect(setup.layoutPicker).toBeVisible();
  const box = await setup.layoutPicker.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 375).toBe(true);
  await setup.layoutPicker.getByRole("radio", { name: /gameplay/i }).click();
  await expect(setup.layoutPicker).toBeHidden();
  await expect(setup.layout).toHaveAccessibleName(/gameplay/i);

  // On a phone the button lives in a bar stuck to the bottom.
  await expect(setup.mobileBar).toBeVisible();
  await expect(setup.findMoments).toHaveCount(1);
  await setup.findMoments.click();
  await page.waitForURL(LIBRARY_HIGHLIGHT_URL);
});
