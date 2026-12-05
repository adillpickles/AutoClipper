import { statSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { libraryPage } from "../selectors/library";
import { resultsPage } from "../selectors/results";
import { samplePage } from "../selectors/sample";
import { startPage } from "../selectors/start";

// Sample mode (#347) over the synthetic sample set (playwright.sample.config.ts): real-looking
// finished analyses, read-only, with a guided tour. Nothing may leave the app's origin, nothing
// may call `/api/v1/`, and nothing may log an error; what needs a server opens the "do this in
// the app" note.

const JOB_A = "job_sample_a";
const JOB_B = "job_sample_b";

/** Console errors, `/api/v1/` requests, and requests to other origins while `page` is used. */
function watch(page: Page, baseURL: string) {
  const errors: string[] = [];
  const outside: string[] = [];
  const apiCalls: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const url = request.url();
    if (/^(data|blob):/.test(url)) return;
    if (!url.startsWith(baseURL)) {
      outside.push(url);
      return;
    }
    const pathname = new URL(url).pathname;
    if (pathname.startsWith("/api/v1/")) {
      apiCalls.push(url);
    }
  });
  return { errors, outside, apiCalls };
}

test("the tour walks job A (opening c004 with captions), editor, colour preview and Export", async ({
  page,
  baseURL,
}, testInfo) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);
  await page.goto(`/jobs/${JOB_A}/results?tour=1`);

  await expect(sample.banner).toContainText(
    /sample mode.*download autoclipper/i,
  );
  await expect(sample.tourStep("top-clips")).toBeVisible();
  // `?tour=1` is dropped once read, so a reload doesn't start it over.
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
  await expect(sample.tour).toBeFocused();
  // Original ranks and curation label are shown honestly.
  await expect(page.getByTestId("sample-curation")).toHaveText(
    /curated sample: 2 clips hidden for language/i,
  );
  await expect(resultsPage(page).count).toContainText(/6 of top 8/i);
  await expect(page.getByTestId("clip-tile").first()).toContainText("#2");

  // On 375 px phone, step 1 must not cover the first row of clips.
  if (testInfo.project.name === "phone") {
    const firstTile = await page.getByTestId("clip-tile").first().boundingBox();
    const cardBox = await sample.tour.boundingBox();
    expect(firstTile).not.toBeNull();
    expect(cardBox).not.toBeNull();
    const cardAboveTile = cardBox!.y + cardBox!.height <= firstTile!.y;
    const cardBelowTile = cardBox!.y >= firstTile!.y + firstTile!.height;
    expect(cardAboveTile || cardBelowTile).toBe(true);
  }

  await sample.tourNext.click();
  await expect(sample.tourStep("open-first")).toBeVisible();
  await expect(sample.tour).toContainText(/open clip #4/i);
  // Next opens c004 (the curated clip with speech captions, not silent c002).
  await sample.tourNext.click();
  await expect(page).toHaveURL(/[?&]clip=c004/);
  await expect(sample.tourStep("why")).toBeVisible();
  await expect(resultsPage(page).clipDialog.first()).toContainText(/chat/i);

  // Keyboard path inside the active clip dialog: Tab wraps within dialog + coach, never body.
  await sample.tourNext.focus();
  await page.keyboard.press("Tab");
  const activeInDialog = await page.evaluate(() => {
    const active = document.activeElement;
    const modal = document.querySelector('[role="dialog"][aria-modal="true"]');
    return (
      active !== null &&
      active !== document.body &&
      Boolean(modal?.contains(active))
    );
  });
  expect(activeInDialog).toBe(true);

  await sample.tourNext.click();
  await expect(sample.tourStep("play")).toBeVisible();
  await sample.tourNext.click();
  await expect(sample.tourStep("open-editor")).toBeVisible();

  // Next opens the editor on c004.
  await sample.tourNext.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results/c004$`));
  await expect(sample.tourStep("captions")).toBeVisible();
  await sample.tourNext.click();
  await expect(sample.tourStep("caption-colour")).toBeVisible();

  // On phone, a faithful live caption preview is visible beside/above the swatches.
  if (testInfo.project.name === "phone") {
    await expect(page.getByTestId("mobile-caption-preview")).toBeVisible();
  }

  // Picking a colour is the step: the tour moves on by itself.
  await page
    .getByTestId("caption-options")
    .getByRole("radiogroup")
    .first()
    .getByRole("radio")
    .nth(3)
    .click();
  await expect(sample.tourStep("export")).toBeVisible();

  // Export, edited, can't render here: the note explains, then the tour ends.
  await page.getByRole("button", { name: /^export$/i }).click();
  await expect(sample.note).toBeVisible();
  await expect(sample.noteTitle).toHaveText(/exports render on your pc/i);
  await expect(sample.tour).toBeHidden();
  await sample.keepExploring.click();
  await expect(sample.tourStep("done")).toBeVisible();
  await sample.tourDone.click();
  await expect(sample.tour).toBeHidden();
  await expect(page.getByText(/couldn't be rendered|try again/i)).toHaveCount(
    0,
  );

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("List view restart, Back from Why, and reload suspension on Library work cleanly", async ({
  page,
  baseURL,
}, testInfo) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);

  // Remember List view before starting the tour.
  await page.goto("/library");
  await page.evaluate(() => {
    window.localStorage.setItem("autoclipper.results-view", "list");
    window.localStorage.setItem("autoclipper.sample-tour.seen", "1");
  });
  await expect(page.getByTestId("sample-curation")).toHaveText(
    /curated sample: 3 clips hidden for language/i,
  );

  // Check List-view Back from "Why" across desktop widths (1440 px and 1280 px, where c004 sits
  // in the right column of the 2-column list) as well as phone.
  const widths =
    testInfo.project.name === "desktop"
      ? [
          { width: 1440, height: 900 },
          { width: 1280, height: 800 },
        ]
      : [page.viewportSize()!];

  for (const vp of widths) {
    if (testInfo.project.name === "desktop") {
      await page.setViewportSize(vp);
    }
    await page.goto(`/jobs/${JOB_A}/results`);
    await expect(resultsPage(page).view(/list/i)).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await sample.takeTour.click();
    await expect(sample.tourStep("top-clips")).toBeVisible();
    await sample.tourNext.click();
    await expect(sample.tourStep("open-first")).toBeVisible();

    // Next in List view opens the clip pop-up and shows Why with the dialog visible.
    await sample.tourNext.click();
    await expect(page).toHaveURL(/[?&]clip=c004/);
    await expect(sample.tourStep("why")).toBeVisible();
    await expect(resultsPage(page).clipDialog.first()).toBeVisible();

    // Back from Why closes the pop-up, remeasures & refocuses the coach inside the viewport.
    await sample.tour.getByRole("button", { name: /^back$/i }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
    await expect(sample.tourStep("open-first")).toBeVisible();
    await expect(resultsPage(page).clipDialog).toHaveCount(1); // only the tour card remains

    const cardBox = await sample.tour.boundingBox();
    const nextBox = await sample.tourNext.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(nextBox).not.toBeNull();
    expect(cardBox!.x).toBeGreaterThanOrEqual(0);
    expect(cardBox!.y).toBeGreaterThanOrEqual(0);
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(vp.width);
    expect(cardBox!.y + cardBox!.height).toBeLessThanOrEqual(vp.height);
    expect(nextBox!.x).toBeGreaterThanOrEqual(0);
    expect(nextBox!.x + nextBox!.width).toBeLessThanOrEqual(vp.width);

    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement;
          const card = document.querySelector("[data-walkthrough-card]");
          return (
            active !== null &&
            active !== document.body &&
            Boolean(card?.contains(active))
          );
        }),
      )
      .toBe(true);

    // A second Next after Back still works cleanly and re-opens c004 on Why.
    await sample.tourNext.click();
    await expect(page).toHaveURL(/[?&]clip=c004/);
    await expect(sample.tourStep("why")).toBeVisible();
    await sample.tour.getByRole("button", { name: /^back$/i }).click();
    await expect(sample.tourStep("open-first")).toBeVisible();
  }

  // Leaving for Library and reloading suspends the tour there; returning resumes cleanly.
  await page.goto("/library");
  await page.reload();
  await expect(sample.tour).toBeHidden();

  await page.goto(`/jobs/${JOB_A}/results`);
  await expect(sample.tourStep("open-first")).toBeVisible();

  // Opening clip and pressing Escape on the focused coach skips the tour without closing the clip.
  await sample.tourNext.click();
  await expect(sample.tourStep("why")).toBeVisible();
  await sample.tour.press("Escape");
  await expect(sample.tour).toBeHidden();
  await expect(resultsPage(page).clipDialog.first()).toBeVisible();
  const focusNotBody = await page.evaluate(
    () => document.activeElement !== document.body,
  );
  expect(focusNotBody).toBe(true);

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("both jobs work, direct-link reloads stay healthy, and unsupported setup/settings pages show sample guidance", async ({
  page,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);

  await page.goto("/library");
  await page.evaluate(() =>
    window.localStorage.setItem("autoclipper.sample-tour.seen", "1"),
  );

  // Job B opens with its own curation note and c001 tour target.
  await page.goto(`/jobs/${JOB_B}/results?tour=1`);
  await expect(resultsPage(page).vodTitle).toHaveText(/synthetic stream b/i);
  await expect(page.getByTestId("sample-curation")).toHaveText(
    /curated sample: 1 clip hidden for language/i,
  );
  await sample.tourNext.click();
  await expect(sample.tour).toContainText(/open clip #1/i);
  await sample.tourSkip.click();

  // Direct link to a clip on Job A survives reload cleanly.
  await page.goto(`/jobs/${JOB_A}/results?clip=c004`);
  await page.reload();
  await expect(resultsPage(page).clipDialog.first()).toBeVisible();

  // Direct link to an unsupported VOD on /new shows the sample message directly with a Library link.
  await page.goto("/new?vod=123456789");
  await expect(
    page.getByRole("heading", { name: /analyze your own streams in the app/i }),
  ).toBeVisible();
  await expect(page.getByText(/couldn't look up the vod/i)).toHaveCount(0);
  await expect(sample.note).toBeHidden();
  await expect(
    page.getByRole("link", { name: /open the sample library/i }),
  ).toHaveAttribute("href", "/library");

  // Settings shows the download message for output folder and browser-local label on profiles.
  await page.goto("/settings");
  await expect(page.getByText(/connect to the local backend/i)).toHaveCount(0);
  await expect(
    page.getByText(/your output folder and tools are set up on your own pc/i),
  ).toBeVisible();
  await expect(
    page.getByRole("main").getByRole("link", { name: /download autoclipper/i }),
  ).toBeVisible();
  await expect(page.getByTestId("sample-profiles-note")).toHaveText(
    /saved in this browser only/i,
  );

  // What needs the app opens the note, never an error.
  await page.goto("/");
  const start = startPage(page);
  await start.vodInput.fill("https://www.twitch.tv/videos/123456789");
  await start.submit.click();
  await expect(sample.noteTitle).toHaveText(/analyze your own streams/i);
  await expect(sample.noteDownload).toHaveAttribute("href", /releases/);
  await sample.keepExploring.click();

  await page.goto("/library");
  const library = libraryPage(page);
  const job = library.job("9100000001");
  await job.hover();
  await library.deleteButton(job).click();
  await expect(sample.noteTitle).toHaveText(/read-only/i);
  await sample.keepExploring.click();

  await page.goto(`/jobs/${JOB_A}/results`);
  await resultsPage(page).openHighlights.click();
  await expect(sample.noteTitle).toHaveText(/highlights videos render/i);
  await sample.keepExploring.click();

  await page.goto("/channels");
  await expect(
    page.getByRole("heading", { name: /track channels in the app/i }),
  ).toBeVisible();

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("clips advance playback in Chromium and complete file downloads", async ({
  page,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  await page.goto("/library");
  await page.evaluate(() =>
    window.localStorage.setItem("autoclipper.sample-tour.seen", "1"),
  );
  await page.goto(`/jobs/${JOB_A}/results?clip=c004`);

  const dialog = resultsPage(page).clipDialog.first();
  await expect(dialog).toBeVisible();

  // Start playback and assert real advancing playback in Chromium.
  const playBtn = dialog.locator('button[aria-label^="Play"]');
  await playBtn.click();
  const video = dialog.locator("video");
  await expect
    .poll(
      async () =>
        video.evaluate((el: HTMLVideoElement) => ({
          ready: el.readyState,
          time: el.currentTime,
          err: el.error?.code ?? null,
        })),
      { timeout: 10_000 },
    )
    .toEqual(
      expect.objectContaining({
        err: null,
      }),
    );
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0.1);

  // Trigger a real clip download and assert it finishes with non-empty bytes.
  const downloadLink = dialog.getByRole("link", { name: /^download clip 4$/i });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    downloadLink.click(),
  ]);
  expect(await download.failure()).toBeNull();
  expect(download.suggestedFilename()).toMatch(/\.mp4$/i);
  const downloadedPath = await download.path();
  expect(downloadedPath).toBeTruthy();
  expect(statSync(downloadedPath!).size).toBeGreaterThan(1000);

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});
