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

/** Mark the tour seen, so a page opens without it starting by itself. */
async function tourSeen(page: Page) {
  await page.goto("/settings");
  await page.evaluate(() =>
    window.localStorage.setItem("autoclipper.sample-tour.seen", "1"),
  );
}

test("opening the sample offers the tour, and each action step waits for the action", async ({
  page,
  baseURL,
}, testInfo) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);
  const results = resultsPage(page);
  const phone = testInfo.project.name === "phone";

  // The first visit stays on the sample's front page; after a beat a small card offers the tour.
  await page.goto("/");
  const historyBefore = await page.evaluate(() => window.history.length);
  await expect(sample.welcome).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect(sample.tour).toBeHidden();
  await expect(sample.banner).toBeHidden();
  await expect(sample.welcomeTake).toBeFocused();
  await sample.welcomeTake.click();
  await expect(sample.welcome).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
  await expect(sample.tourStep("open-first")).toBeVisible();
  await expect(sample.tour).toBeFocused();
  await expect(sample.tour).toContainText(/open clip #2/i);
  // No banner, no curation label; the kept clips are numbered 1..N.
  await expect(page.getByText(/sample mode/i)).toHaveCount(0);
  await expect(
    page.getByText(/curated sample|hidden for language/i),
  ).toHaveCount(0);
  await expect(results.count).toContainText(/top 6/i);
  await expect(page.getByTestId("clip-tile").first()).toContainText("#1");
  // The tour restarts from Settings, not the top bar.
  await expect(
    page.getByRole("banner").getByRole("button", { name: /tour/i }),
  ).toHaveCount(0);

  // The spotlight dims the page around the clip; Next waits for the clip to be opened.
  await expect(sample.tourSpotlight).toHaveCount(1);
  await expect(sample.tourNext).toBeDisabled();
  await expect(sample.tourHint).toHaveText(/open the clip to continue/i);
  await sample.tour.press("ArrowRight");
  await expect(sample.tourStep("open-first")).toBeVisible();
  await expect(page.locator("[data-walkthrough-ring][data-pulse]")).toHaveCount(
    1,
  );

  // On a phone the card docks clear of the clip it points at.
  if (phone) {
    const tile = await page
      .locator('[data-tour-candidate="c004"]')
      .first()
      .boundingBox();
    const card = await sample.tour.boundingBox();
    expect(
      card!.y + card!.height <= tile!.y || card!.y >= tile!.y + tile!.height,
    ).toBe(true);
  }

  // Each action gets a calm moment: the next card's frame shows at once, its text a moment later.
  await results.openClip(2).click();
  await expect(page).toHaveURL(/[?&]clip=c004/);
  await expect(sample.tour).toBeHidden();
  await expect(sample.tourSkeleton).toHaveAttribute(
    "data-walkthrough-step",
    "why",
  );
  await expect(sample.tour).toBeVisible();
  await expect(sample.tourSkeleton).toHaveCount(0);
  await expect(sample.tourStep("why")).toBeVisible();
  await expect(sample.tour).toContainText(/rank order/i);
  await expect(results.clipDialog.first()).toContainText(/chat/i);

  // Keyboard path inside the clip dialog: Tab stays inside the dialog and the card.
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

  // Why → Play: Next waits for play; pressing play moves on without restarting anything.
  await sample.tourNext.click();
  await expect(sample.tourStep("play")).toBeVisible();
  await expect(sample.tourNext).toBeDisabled();
  await expect(sample.tourHint).toHaveText(/press play to continue/i);
  const pressedPlay = Date.now();
  await results.clipDialog
    .first()
    .locator('button[aria-label^="Play"]')
    .first()
    .click();
  // One click on the big button plays it: it isn't paused and its time moves on.
  const tourVideo = results.clipDialog
    .first()
    .locator('[data-tour="clip-player"] video')
    .first();
  await expect
    .poll(() =>
      tourVideo.evaluate((el: HTMLVideoElement) => !el.paused && !el.ended),
    )
    .toBe(true);
  const startedAt = await tourVideo.evaluate(
    (el: HTMLVideoElement) => el.currentTime,
  );
  await expect
    .poll(() => tourVideo.evaluate((el: HTMLVideoElement) => el.currentTime))
    .toBeGreaterThan(startedAt + 0.2);
  // While the clip plays, the player stays lit (the page around it dims); the next card's frame
  // waits where it will show, with nothing to read or press yet.
  await expect(sample.tour).toBeHidden();
  await expect(sample.tourSpotlight).toHaveCount(1);
  await expect(sample.tourSkeleton).toHaveAttribute(
    "data-walkthrough-step",
    "open-editor",
  );
  // Measured once its short rise-in is over.
  await page.waitForTimeout(500);
  await expect(sample.tourSkeleton).toHaveCount(1);
  const frame = await sample.tourSkeleton.boundingBox();
  const player = await results.clipDialog
    .first()
    .locator('[data-tour="clip-player"]')
    .first()
    .boundingBox();
  const lit = await sample.tourSpotlight.boundingBox();
  expect(lit!.x).toBeLessThanOrEqual(player!.x + 1);
  expect(lit!.y).toBeLessThanOrEqual(player!.y + 1);
  expect(lit!.x + lit!.width).toBeGreaterThanOrEqual(
    player!.x + player!.width - 1,
  );
  // Two seconds of watching (sooner if it's paused), then the next step's text.
  await expect(sample.tourHint).toHaveText(/press edit clip to continue/i, {
    timeout: 8_000,
  });
  const watched = Date.now() - pressedPlay;
  expect(watched).toBeGreaterThan(1_900);
  expect(watched).toBeLessThan(3_600);
  await expect(sample.tourStep("open-editor")).toBeVisible();
  // The text came into the frame where it waited: the card didn't move.
  const shownCard = await sample.tour.boundingBox();
  expect(Math.abs(shownCard!.x - frame!.x)).toBeLessThan(2);
  expect(Math.abs(shownCard!.y - frame!.y)).toBeLessThan(2);
  expect(Math.abs(shownCard!.height - frame!.height)).toBeLessThan(2);
  await expect(sample.tourNext).toBeDisabled();

  // The editor opens from its own button.
  await results.clipDialog
    .first()
    .getByRole("link", { name: /^edit clip/i })
    .first()
    .click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results/c004$`));
  await expect(sample.tourStep("captions")).toBeVisible();
  await expect(sample.tourNext).toBeDisabled();
  await expect(sample.tourHint).toHaveText(/pick a colour to continue/i);

  // Opening Captions moves the paused preview onto the first spoken line (1 s into the clip).
  await page
    .getByRole("button", { name: /^captions$/i })
    .first()
    .click();
  const swatches = page
    .getByTestId("caption-options")
    .getByRole("radiogroup")
    .first();
  await expect(swatches).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Math.max(
          ...Array.from(document.querySelectorAll("main video")).map(
            (video) => (video as HTMLVideoElement).currentTime,
          ),
        ),
      ),
    )
    .toBeGreaterThan(4.5);
  if (phone) {
    await expect(page.getByTestId("mobile-caption-preview")).toBeVisible();
  }

  // Picking a colour unlocks Next and stays on the step, so the change can be seen.
  await swatches.getByRole("radio").nth(3).click();
  await expect(sample.tourStep("captions")).toBeVisible();
  await expect(sample.tourNext).toBeEnabled();
  await sample.tourNext.click();

  // Export waits for Export, "renders" for a moment, then offers the download.
  await expect(sample.tourStep("export")).toBeVisible();
  await expect(sample.tourNext).toBeDisabled();
  await page
    .locator('[data-tour="editor-export"]')
    .getByRole("button", { name: /^export$/i })
    .click();
  await expect(page.getByRole("progressbar").first()).toBeVisible();
  const download = page
    .locator('[data-tour="editor-export"]')
    .getByRole("link", { name: /^download clip$/i });
  await expect(download).toBeVisible({ timeout: 8_000 });
  await expect(sample.tour).toContainText(/download your clip/i);
  await expect(sample.tour).toContainText(/on your pc/i);
  await expect(sample.tourNext).toBeEnabled();
  await expect(sample.note).toBeHidden();

  // Back and forth after the export: the step still reads "Download your clip".
  await sample.tourBack.click();
  await expect(sample.tourStep("captions")).toBeVisible();
  await sample.tourNext.click();
  await expect(sample.tourStep("export")).toBeVisible();
  await expect(sample.tour).toContainText(/download your clip/i);

  // The end card: Download the app is the main action, Explore the sample the quiet one, no Back.
  await sample.tourNext.click();
  await expect(sample.tourStep("done")).toBeVisible();
  await expect(sample.tourDownload).toHaveAttribute("href", /releases/);
  await expect(sample.tourBack).toHaveCount(0);
  await expect(page.getByText(/couldn't be rendered|try again/i)).toHaveCount(
    0,
  );
  // Explore goes to the sample's home, and the tour left no steps in the history: Back leaves
  // for where the visitor was before it.
  await sample.tourExplore.click();
  await expect(sample.tour).toBeHidden();
  await expect(page).toHaveURL(/\/$/);
  expect(await page.evaluate(() => window.history.length)).toBe(historyBefore);
  await expect(sample.banner).toBeHidden();
  await expect(sample.welcome).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL("about:blank");

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("Maybe later leaves a bar until the tour is taken or the bar closed, and ?tour=1 asks again", async ({
  page,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);

  // Maybe later: the card goes, a slim bar stays at the top, across pages and reloads.
  await page.goto("/library");
  await expect(sample.welcome).toBeVisible();
  await sample.welcomeLater.click();
  await expect(sample.welcome).toBeHidden();
  await expect(sample.banner).toBeVisible();
  await expect(sample.tour).toBeHidden();
  const bar = await sample.banner.boundingBox();
  expect(bar!.y).toBe(0);
  await page.reload();
  await expect(sample.banner).toBeVisible();
  await page.goto("/");
  await expect(sample.banner).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(sample.welcome).toBeHidden();

  // Its button starts the tour; once taken, no bar.
  await sample.bannerTake.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
  await expect(sample.tourStep("open-first")).toBeVisible();
  await expect(sample.banner).toBeHidden();
  await sample.tourSkip.click();
  await expect(sample.tour).toBeHidden();
  await expect(sample.banner).toBeHidden();

  // `?tour=1` (the landing page's Try button) asks again, even after the tour.
  await page.goto("/?tour=1");
  await expect(sample.welcome).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  // Esc is Maybe later too.
  await page.keyboard.press("Escape");
  await expect(sample.welcome).toBeHidden();
  await expect(sample.banner).toBeVisible();

  // Closing the bar is for good.
  await sample.bannerClose.click();
  await expect(sample.banner).toBeHidden();
  await page.reload();
  await page.waitForTimeout(1_000);
  await expect(sample.banner).toBeHidden();
  await expect(sample.welcome).toBeHidden();

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("List and Timeline views, Back from Why, and reload suspension on Library work cleanly", async ({
  page,
  baseURL,
}, testInfo) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);
  const results = resultsPage(page);

  await tourSeen(page);
  await page.evaluate(() =>
    window.localStorage.setItem("autoclipper.results-view", "list"),
  );

  // List-view Back from "Why" at 1440 px and 1280 px (c004 in the right column) and on a phone.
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
    await expect(sample.tour).toBeHidden();
    await expect(results.view(/list/i)).toHaveAttribute("aria-checked", "true");
    await page.goto(`/jobs/${JOB_A}/results?tour=1`);
    await sample.welcomeTake.click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
    await expect(sample.tourStep("open-first")).toBeVisible();

    // A List row has no pop-up of its own: Next opens it.
    await sample.tourNext.click();
    await expect(page).toHaveURL(/[?&]clip=c004/);
    await expect(sample.tourStep("why")).toBeVisible();
    await expect(results.clipDialog.first()).toBeVisible();

    // Back from Why closes the pop-up and keeps the card inside the window, focused.
    await sample.tourBack.click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
    await expect(sample.tourStep("open-first")).toBeVisible();
    await expect(results.clipDialog).toHaveCount(1); // only the tour card remains

    const cardBox = await sample.tour.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.x).toBeGreaterThanOrEqual(0);
    expect(cardBox!.y).toBeGreaterThanOrEqual(0);
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(vp.width);
    expect(cardBox!.y + cardBox!.height).toBeLessThanOrEqual(vp.height);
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

    // The tour survives a reload, so end it before the next width loads the page again.
    if (vp !== widths[widths.length - 1]) {
      await sample.tourSkip.click();
      await expect(sample.tour).toBeHidden();
    }
  }

  // Timeline view: the tour points at the clip's row there, and its Open button moves it on.
  await results.view(/timeline/i).click();
  const row = page.locator('[data-moment-row="c004"]');
  await expect(row).toBeVisible();
  await expect(page.locator("[data-walkthrough-ring]")).toHaveCount(1);
  await expect
    .poll(async () => {
      const ring = await page.locator("[data-walkthrough-ring]").boundingBox();
      const rowBox = await row.boundingBox();
      return Math.abs(ring!.y + 6 - rowBox!.y);
    })
    .toBeLessThan(4);
  await row.getByRole("button", { name: /^open clip 2$/i }).click();
  await expect(sample.tourStep("why")).toBeVisible();
  // The tour opened the clip in place (no history entry); closing it takes the tour back to its
  // first step.
  await results.clipDialog
    .first()
    .getByRole("button", { name: /^close$/i })
    .click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
  await expect(sample.tourStep("open-first")).toBeVisible();

  // Leaving for Library and reloading suspends the tour there; returning resumes cleanly.
  await page.goto("/library");
  await page.reload();
  await expect(sample.tour).toBeHidden();
  await page.goto(`/jobs/${JOB_A}/results`);
  await expect(sample.tourStep("open-first")).toBeVisible();

  // Escape on the focused card skips the tour without closing the clip.
  await sample.tourNext.click();
  await expect(sample.tourStep("why")).toBeVisible();
  await sample.tour.press("Escape");
  await expect(sample.tour).toBeHidden();
  await expect(results.clipDialog.first()).toBeVisible();
  const focusNotBody = await page.evaluate(
    () => document.activeElement !== document.body,
  );
  expect(focusNotBody).toBe(true);

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("a link to an analysis the sample doesn't have goes to the Library and offers the tour", async ({
  page,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);
  await tourSeen(page);

  await page.goto("/jobs/job_from_an_old_sample/results");
  await expect(sample.welcome).toBeVisible();
  await expect(page).toHaveURL(/\/library$/);
  await sample.welcomeTake.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
  await expect(sample.tourStep("open-first")).toBeVisible();
  const context = await page.evaluate(() =>
    window.sessionStorage.getItem("autoclipper.sample-tour.context"),
  );
  expect(context).not.toContain("job_from_an_old_sample");
  await expect(page.getByText(/analysis not found/i)).toHaveCount(0);

  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("both jobs work, direct-link reloads stay healthy, and unsupported setup/settings pages show sample guidance", async ({
  page,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  const sample = samplePage(page);

  await tourSeen(page);

  // Job B starts its tour on its own tour clip (c001).
  await page.goto(`/jobs/${JOB_B}/results?tour=1`);
  await expect(resultsPage(page).vodTitle).toHaveText(/synthetic stream b/i);
  await sample.welcomeTake.click();
  await expect(sample.tourStep("open-first")).toBeVisible();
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
    page.getByRole("link", { name: /open the library/i }),
  ).toHaveAttribute("href", "/library");

  // Settings shows only what works in the sample: profiles (kept in this browser) and Help,
  // whose "Restart the tour" starts the tour over on the first stream.
  await page.goto("/settings");
  await expect(page.getByText(/connect to the local backend/i)).toHaveCount(0);
  await expect(page.getByText(/output folder/i)).toHaveCount(0);
  await expect(page.getByTestId("sample-profiles-note")).toHaveText(
    /saved in this browser only/i,
  );
  await expect(
    page.getByRole("heading", { name: /^help$/i, level: 2 }),
  ).toBeVisible();
  await sample.restartTour.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${JOB_A}/results$`));
  await expect(sample.tourStep("open-first")).toBeVisible();
  await sample.tourSkip.click();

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
  await expect(
    page.getByRole("main").getByRole("link", { name: /open the library/i }),
  ).toHaveAttribute("href", "/library");

  // The composer's file options say so in the menu itself.
  await page.goto("/");
  await page.getByRole("button", { name: /add a video file/i }).click();
  await page.getByRole("menuitem", { name: /use a file path/i }).click();
  await expect(sample.noteTitle).toHaveText(/analyze your own streams/i);
  await sample.keepExploring.click();

  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
  expect(seen.apiCalls).toEqual([]);
});

test("on a slow connection the pop-up's clip is ready before Play, and one click plays it", async ({
  page,
  context,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  await tourSeen(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 300,
    downloadThroughput: (1.5 * 1e6) / 8,
    uploadThroughput: (1 * 1e6) / 8,
  });
  await page.goto(`/jobs/${JOB_A}/results?clip=c004`);
  const dialog = resultsPage(page).clipDialog.first();
  const video = dialog.locator("video").first();
  // It loads as the pop-up opens, before anyone presses Play.
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), {
      timeout: 20_000,
    })
    .toBeGreaterThanOrEqual(3);
  await dialog.locator('button[aria-label^="Play"]').click();
  await expect
    .poll(
      () =>
        video.evaluate((el: HTMLVideoElement) =>
          el.paused ? -1 : el.currentTime,
        ),
      { timeout: 3_000 },
    )
    .toBeGreaterThan(0.2);
  expect(seen.errors).toEqual([]);
  expect(seen.outside).toEqual([]);
});

test("clips advance playback in Chromium and complete file downloads", async ({
  page,
  baseURL,
}) => {
  const seen = watch(page, baseURL!);
  await tourSeen(page);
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
  const downloadLink = dialog.getByRole("link", { name: /^download clip 2$/i });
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
