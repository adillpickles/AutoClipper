import { expect, type Page } from "@playwright/test";

import {
  LIBRARY_HIGHLIGHT_URL,
  RESULTS_URL,
  SETUP_URL,
  setupPage,
  startPage,
} from "./selectors";

/**
 * How long a test waits for one render, and the time limit of a test that waits for renders.
 * Against the backend mock the renders are real FFmpeg work on a shared queue: the two test
 * workers' jobs queue their automatic clips and highlights videos too, and a results page asks
 * for its clips at user priority (api-contract.md § 6.1a), so a render the test asked for can
 * wait behind a minute of other tests' renders on a busy CI runner.
 */
export const RENDER_TIMEOUT_MS = 150_000;
export const RENDER_TEST_TIMEOUT_MS = 300_000;

/**
 * A VOD link no other test submits. Tests run in parallel against one backend in the
 * `E2E_API_ORIGIN` variant, and a VOD another test already analyzed comes back finished
 * (api-contract.md § 3.1), so a test that needs a new job uses its own ID. Any ID works in
 * mock mode; this one never matches a mock scenario (`90000000xx`).
 */
export function freshVodUrl(): string {
  const id = `91${String(Date.now()).slice(-6)}${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`;
  return `https://www.twitch.tv/videos/${id}`;
}

/** The video ID in a VOD link. */
export function vodIdOf(url: string): string {
  return url.slice(url.lastIndexOf("/") + 1);
}

/** The job the library was opened to outline (`/library?highlight=<job_id>`). */
export function highlightedJobId(page: Page): string {
  const id = new URL(page.url()).searchParams.get("highlight");
  if (!id) throw new Error(`No highlighted job in ${page.url()}`);
  return id;
}

/** Paste `vod` on the start page and continue to the setup page. */
export async function openSetup(page: Page, vod: string): Promise<void> {
  const start = startPage(page);
  await start.vodInput.fill(vod);
  await expect(start.submit).toBeEnabled();
  await start.submit.click();
  await page.waitForURL(SETUP_URL);
  await expect(setupPage(page).title).toBeVisible();
}

/**
 * From the start page: paste `vod`, continue to the setup page and press "Find moments". A new
 * job opens the library with its tile outlined; a finished analysis of the same VOD and options
 * opens its results instead (api-contract.md § 3.1). Returns where it landed.
 */
export async function startAnalysis(
  page: Page,
  vod: string,
): Promise<"library" | "results"> {
  await openSetup(page, vod);
  const findMoments = setupPage(page).findMoments;
  await expect(findMoments).toBeEnabled();
  await findMoments.click();
  await page.waitForURL(
    (url) =>
      LIBRARY_HIGHLIGHT_URL.test(url.pathname + url.search) ||
      RESULTS_URL.test(url.pathname),
  );
  return RESULTS_URL.test(new URL(page.url()).pathname) ? "results" : "library";
}
