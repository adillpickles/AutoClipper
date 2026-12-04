import { expect, test, type Page } from "@playwright/test";

import { libraryPage } from "../selectors/library";
import { resultsPage } from "../selectors/results";
import { samplePage } from "../selectors/sample";
import { startPage } from "../selectors/start";

// Sample mode (#347) over the synthetic sample set (playwright.sample.config.ts): real-looking
// finished analyses, read-only, with a guided tour. Nothing may leave the app's origin and
// nothing may log an error; what needs a server opens the "do this in the app" note.

const JOB = "job_sample_a";

/** Console errors and requests to other origins while `page` is used. */
function watch(page: Page, baseURL: string) {
  const errors: string[] = [];
  const outside: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(baseURL) && !/^(data|blob):/.test(url)) {
      outside.push(url);
    }
  });
  return { errors, outside };
}

test("the tour walks a stream's top clips, the clip, the editor and Export", async ({
  page,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);
  await page.goto(`/jobs/${JOB}/results?tour=1`);

  await expect(sample.banner).toContainText(
    /sample mode.*download autoclipper/i,
  );
  await expect(sample.tourStep("top-clips")).toBeVisible();
  // `?tour=1` is dropped once read, so a reload doesn't start it over.
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB}/results$`));
  await expect(sample.tour).toBeFocused();

  await sample.tourNext.click();
  await expect(sample.tourStep("open-first")).toBeVisible();
  // Next opens the #1 clip.
  await sample.tourNext.click();
  await expect(page).toHaveURL(/[?&]clip=c001/);
  await expect(sample.tourStep("why")).toBeVisible();
  await expect(resultsPage(page).clipDialog.first()).toContainText(/chat/i);

  await sample.tourNext.click();
  await expect(sample.tourStep("play")).toBeVisible();
  await sample.tourNext.click();
  await expect(sample.tourStep("open-editor")).toBeVisible();

  // Next opens the editor.
  await sample.tourNext.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB}/results/c001$`));
  await expect(sample.tourStep("captions")).toBeVisible();
  await sample.tourNext.click();
  await expect(sample.tourStep("caption-colour")).toBeVisible();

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
  // No failure under the canvas: the clip is as it was.
  await expect(page.getByText(/couldn't be rendered|try again/i)).toHaveCount(
    0,
  );

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
});

test("the tour can be skipped with Escape and started again from the banner", async ({
  page,
}) => {
  const sample = samplePage(page);
  await page.goto(`/jobs/${JOB}/results?tour=1`);
  await expect(sample.tourStep("top-clips")).toBeVisible();
  await sample.tour.press("Escape");
  await expect(sample.tour).toBeHidden();

  // Exploring freely, then the banner's tour starts over on a results page.
  await page.goto("/library");
  await sample.takeTour.click();
  await expect(page).toHaveURL(/\/jobs\/job_sample_[ab]\/results$/);
  await expect(sample.tourStep("top-clips")).toBeVisible();
  await sample.tourSkip.click();
  await expect(sample.tour).toBeHidden();
});

test("a first visit starts the tour once; it doesn't block the page", async ({
  page,
}) => {
  const sample = samplePage(page);
  await page.goto(`/jobs/${JOB}/results`);
  await expect(sample.tourStep("top-clips")).toBeVisible();
  // The page under the card still works: open clip 2 directly.
  await resultsPage(page).openClip(2).click();
  await expect(page).toHaveURL(/[?&]clip=c002/);
  await page.keyboard.press("Escape");
  await sample.tourSkip.click();

  await page.goto(`/jobs/job_sample_b/results`);
  await expect(resultsPage(page).vodTitle).toHaveText(/synthetic stream b/i);
  await expect(sample.tour).toBeHidden();
});

test("what needs the app opens the note, never an error", async ({ page }) => {
  const sample = samplePage(page);
  // Mark the tour seen, so it stays out of the way.
  await page.goto("/library");
  await page.evaluate(() =>
    window.localStorage.setItem("autoclipper.sample-tour.seen", "1"),
  );

  // A new analysis from the start page.
  await page.goto("/");
  const start = startPage(page);
  await start.vodInput.fill("https://www.twitch.tv/videos/123456789");
  await start.submit.click();
  await expect(sample.noteTitle).toHaveText(/analyze your own streams/i);
  await expect(sample.noteDownload).toHaveAttribute("href", /releases/);
  await sample.keepExploring.click();
  await expect(sample.note).toBeHidden();

  // Deleting from the library.
  await page.goto("/library");
  const library = libraryPage(page);
  const job = library.job("9100000001");
  await job.hover();
  await library.deleteButton(job).click();
  await expect(sample.noteTitle).toHaveText(/read-only/i);
  await sample.keepExploring.click();

  // A highlights video, on a results page.
  await page.goto(`/jobs/${JOB}/results`);
  await resultsPage(page).openHighlights.click();
  await expect(sample.noteTitle).toHaveText(/highlights videos render/i);
  await sample.keepExploring.click();

  // Channels: the whole page says it's in the app.
  await page.goto("/channels");
  await expect(
    page.getByRole("heading", { name: /track channels in the app/i }),
  ).toBeVisible();
});

test("the clips play from the sample and download as files", async ({
  page,
}) => {
  await page.goto("/library");
  await page.evaluate(() =>
    window.localStorage.setItem("autoclipper.sample-tour.seen", "1"),
  );
  await page.goto(`/jobs/${JOB}/results`);
  await expect(resultsPage(page).count).toContainText(/6/);
  const download = page
    .getByRole("main")
    .getByRole("link", { name: /^download clip 1$/i });
  await expect(download).toHaveAttribute("href", "/sample-test/media/clip.mp4");
});
