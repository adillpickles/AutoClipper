import { expect, type Page } from "@playwright/test";

import { RESULTS_URL, SETUP_URL, setupPage, startPage } from "./selectors";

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

/**
 * The job the page is about: the job's own page (`/jobs/<id>/…`, where "Find moments" lands
 * since #306), or the library opened to outline it (`/library?highlight=<id>`).
 */
export function highlightedJobId(page: Page): string {
  const url = new URL(page.url());
  const id =
    /^\/jobs\/([^/]+)/.exec(url.pathname)?.[1] ??
    url.searchParams.get("highlight");
  if (!id) throw new Error(`No job in ${page.url()}`);
  return decodeURIComponent(id);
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
 * From the start page: paste `vod`, continue to the setup page and press "Find moments", which
 * opens the job's page (its progress while it runs, then the clips). `reused` is true when a
 * finished analysis of the same VOD and options came back (api-contract.md § 3.1): its results
 * open with `?reused=1`.
 */
export async function findMoments(
  page: Page,
  vod: string,
): Promise<{ jobId: string; reused: boolean }> {
  await openSetup(page, vod);
  const button = setupPage(page).findMoments;
  await expect(button).toBeEnabled();
  await button.click();
  await page.waitForURL((url) => RESULTS_URL.test(url.pathname));
  return {
    jobId: highlightedJobId(page),
    reused: new URL(page.url()).searchParams.get("reused") === "1",
  };
}

/**
 * `findMoments`, for specs that go on in the library: a new job then opens the library with its
 * tile outlined ("library"), as "Find moments" itself did before #306; a finished analysis that
 * came back stays on its results ("results").
 */
export async function startAnalysis(
  page: Page,
  vod: string,
): Promise<"library" | "results"> {
  const { jobId, reused } = await findMoments(page, vod);
  if (reused) return "results";
  await page.goto(`/library?highlight=${encodeURIComponent(jobId)}`);
  return "library";
}
