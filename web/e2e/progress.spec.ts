import { expect, test, type Locator, type Page } from "@playwright/test";

import { freshVodUrl, highlightedJobId, startAnalysis } from "./flows";
import { RESULTS_URL, resultsPage } from "./selectors";
import { progressPage } from "./selectors/progress";

// The progress view a job's results page shows while its analysis runs (#307): five steps, the
// current one with its percentage, an estimate, the place in line, then the clips.
//
// The browser mock runs a job in about 20 seconds (queued 2 s, audio 8 s with a measured share),
// so these tests watch it go by. The backend mock (`--jobs mock --step-s 0.2`) finishes a job
// in about a second, so there the tests hold the job in a chosen state by answering the job's
// polls themselves, then let it go.

const API_ORIGIN = process.env.E2E_API_ORIGIN?.trim() || null;
const BACKEND = API_ORIGIN !== null;

type JobJson = Record<string, unknown>;

/** The job polling sees while held: downloading audio, 42% through, about 4 minutes left. */
function heldRunning(job: JobJson): JobJson {
  return {
    ...job,
    state: "running",
    finished_at: null,
    error: null,
    queue_position: null,
    progress: {
      stage: "downloading_audio",
      stage_index: 4,
      stage_count: 6,
      stage_fraction: 0.42,
      message: "Downloading audio",
      overall_fraction: 0.5,
      eta_s: 250,
    },
  };
}

function heldQueued(job: JobJson): JobJson {
  return {
    ...job,
    state: "queued",
    started_at: null,
    finished_at: null,
    error: null,
    progress: null,
    queue_position: 2,
  };
}

/**
 * Start an analysis of a new VOD and return its job ID: from the start page in the browser
 * mock (whose jobs live in the page), with one API call against the backend, so a setup page
 * slowed by other tests' renders can't hold up a test of the progress view.
 */
async function startJob(page: Page): Promise<string> {
  if (API_ORIGIN) {
    const response = await page.request.post(`${API_ORIGIN}/api/v1/jobs`, {
      data: { vod: freshVodUrl() },
    });
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { job_id: string }).job_id;
  }
  await page.goto("/");
  const landed = await startAnalysis(page, freshVodUrl());
  if (landed === "library") return highlightedJobId(page);
  return new URL(page.url()).pathname.split("/")[2];
}

/**
 * Answer the job's polls with `hold(job)` (the server's job, changed) while `hold` is set;
 * `release()` lets the real job through again. Backend mode only: the browser mock makes no
 * requests.
 */
async function holdJob(
  page: Page,
  jobId: string,
  initial: (job: JobJson) => JobJson,
) {
  let hold: ((job: JobJson) => JobJson) | null = initial;
  await page.route(`**/api/v1/jobs/${jobId}`, async (route) => {
    // Read the hold once: `release()` can run while the fetch below is awaited.
    const current = hold;
    if (route.request().method() !== "GET" || !current) {
      return route.fallback();
    }
    const response = await route.fetch();
    const job = (await response.json()) as JobJson;
    await route.fulfill({ response, json: current(job) });
  });
  return {
    set: (next: (job: JobJson) => JobJson) => {
      hold = next;
    },
    release: () => {
      hold = null;
    },
  };
}

/** How many CSS animations are running in `locator`'s element and its descendants. */
function runningAnimations(locator: Locator): Promise<number> {
  return locator.evaluate(
    (element) =>
      element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.playState === "running").length,
  );
}

/** Open a new job's page once it's running (held at the audio step in backend mode). */
async function openRunning(page: Page) {
  const jobId = await startJob(page);
  const held = BACKEND ? await holdJob(page, jobId, heldRunning) : null;
  await page.goto(`/jobs/${jobId}`);
  await page.waitForURL(RESULTS_URL);
  const progress = progressPage(page);
  await expect(progress.current).toBeVisible({ timeout: 30_000 });
  return { jobId, held, progress };
}

test("shows each step of a running analysis, then its clips", async ({
  page,
}) => {
  const { held, progress } = await openRunning(page);
  await expect(progress.steps.getByRole("listitem")).toHaveCount(5);
  await expect(progress.title).toBeVisible();

  // The audio step, current, with its measured share and a bar.
  const audio = progress.step(/^audio/i);
  await expect(audio).toHaveAttribute("aria-current", "step", {
    timeout: 30_000,
  });
  await expect(audio).toContainText(/\d+%/, { timeout: 10_000 });
  await expect(
    audio.getByRole("progressbar", { name: /audio progress/i }),
  ).toBeVisible();
  // The steps before it are ticked; Render is still to come.
  await expect(progress.step(/^chat/i)).toContainText(/done$/);
  await expect(progress.step(/^render/i)).toContainText(/not started$/);
  await expect(progress.scene).toHaveAttribute("data-step", "audio");
  await expect(progress.estimate).toBeVisible();
  await expect(progress.announcer).toHaveText(/^Audio: /);
  // It moves: the scene on the thumbnail and the current step's ring and bar. (The
  // reduced-motion test below checks that nothing does.)
  await expect.poll(() => runningAnimations(progress.scene)).toBeGreaterThan(0);
  await expect
    .poll(() => runningAnimations(progress.current))
    .toBeGreaterThan(0);

  // When the analysis finishes, the clips take the steps' place.
  held?.release();
  await expect(resultsPage(page).count).toBeVisible({ timeout: 90_000 });
  await expect(progress.steps).toBeHidden();
});

test("says where a queued analysis is in line", async ({ page }) => {
  let jobId: string;
  if (BACKEND) {
    jobId = await startJob(page);
    await holdJob(page, jobId, heldQueued);
  } else {
    // The browser mock runs one analysis at a time: a second one waits behind the first.
    await startJob(page);
    jobId = await startJob(page);
  }
  await page.goto(`/jobs/${jobId}`);
  const progress = progressPage(page);
  // In the browser mock the first job may still be queued for a moment, so this one is 2nd.
  await expect(progress.queue).toHaveText(
    BACKEND ? "Queued · 2nd in line" : /^Queued · (1st|2nd) in line$/,
  );
  await expect(progress.current).toHaveCount(0);
  await expect(progress.scene).toHaveCount(0);
  await expect(progress.announcer).toHaveText(/^Queued/);
});

test.describe("on a phone, with reduced motion", () => {
  test.use({
    viewport: { width: 375, height: 812 },
    reducedMotion: "reduce",
  });

  test("holds still, says the same and fits the screen", async ({ page }) => {
    const { progress } = await openRunning(page);
    await expect(progress.scene).toHaveAttribute("data-animated", "false");
    await expect(progress.current).toBeVisible();
    await expect(page.getByTestId("job-step")).not.toBeEmpty();
    expect(await runningAnimations(page.getByRole("main"))).toBe(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
