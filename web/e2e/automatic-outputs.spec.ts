import { expect, test } from "@playwright/test";

import {
  RENDER_TEST_TIMEOUT_MS,
  RENDER_TIMEOUT_MS,
  freshVodUrl,
  highlightedJobId,
  openSetup,
  vodIdOf,
} from "./flows";
import {
  LIBRARY_HIGHLIGHT_URL,
  RESULTS_URL,
  highlightsDialog,
  resultsPage,
  setupPage,
  startPage,
} from "./selectors";

// A job made with the built-in Highlights profile asks for a highlights video and no clips
// (api-contract.md § 6.1a, #268): the results page renders no clip until one is asked for,
// and the highlights dialog opens on the video the job made. Against the backend mock, the
// page's requests are logged to check that no export is created before then.

// A job made with caption options (§ 6.6a): the server's automatic clips carry them, and the
// results page asks for its clips with them too, so every request gets the job's render back
// (`200`) and nothing renders a second time (#313). No page makes such a job yet, so the test
// creates it through the API, which only the backend mode has; the in-browser mock's side is
// src/lib/api/mock-automatic.test.ts.
test("opening the results of a job with caption options renders nothing again", async ({
  page,
  request,
}) => {
  const api = process.env.E2E_API_ORIGIN?.trim();
  test.skip(!api, "needs the backend's API to make the job");
  test.setTimeout(RENDER_TEST_TIMEOUT_MS);
  const created = await request.post(`${api}/api/v1/jobs`, {
    data: {
      vod: vodIdOf(freshVodUrl()),
      // Split facecam: the backend frames each clip with the real detection, so reusing a
      // finished clip goes through its framing check (#313).
      layout: "stacked",
      caption_options: { text_color: "#00ff00", placement: "top" },
    },
  });
  expect(created.ok()).toBe(true);
  const jobId: string = (await created.json()).job_id;
  // Done, with its automatic renders queued.
  await expect
    .poll(
      async () => {
        const job = await (
          await request.get(`${api}/api/v1/jobs/${jobId}`)
        ).json();
        return job.state === "done" && job.automatic_renders?.queuing === false;
      },
      { timeout: 90_000 },
    )
    .toBe(true);
  const statuses: number[] = [];
  page.on("response", (response) => {
    if (
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/exports"
    ) {
      statuses.push(response.status());
    }
  });

  await page.goto(`/jobs/${jobId}`);
  await page.waitForURL(RESULTS_URL);
  await expect(resultsPage(page).count).toBeVisible({ timeout: 90_000 });

  // The page asks for each of its clips once; the server returns the job's own renders.
  await expect.poll(() => statuses.length, { timeout: 30_000 }).toBe(3);
  await page.waitForTimeout(1500);
  expect(statuses).toEqual([200, 200, 200]);
});

test("a highlights-only job makes its video and renders clips only on request", async ({
  page,
}) => {
  test.setTimeout(RENDER_TEST_TIMEOUT_MS);
  const exportPosts: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/exports"
    ) {
      exportPosts.push(request.url());
    }
  });

  await page.goto("/");
  await startPage(page)
    .presets.getByRole("radio", { name: /^highlights$/i })
    .click();
  await openSetup(page, freshVodUrl());
  await setupPage(page).findMoments.click();
  await page.waitForURL(LIBRARY_HIGHLIGHT_URL);
  await page.goto(`/jobs/${highlightedJobId(page)}`);
  await page.waitForURL(RESULTS_URL);

  const results = resultsPage(page);
  await expect(results.count).toBeVisible({ timeout: 90_000 });
  const renderFirst = page.getByRole("button", { name: /^render clip 1$/i });
  await expect(renderFirst).toBeVisible();
  // Give the page time to ask for clips if it were going to.
  await page.waitForTimeout(1500);
  expect(exportPosts).toEqual([]);

  // The highlights dialog opens on the job's own video once it's rendered.
  await results.openHighlights.click();
  const highlights = highlightsDialog(page);
  await expect(highlights.dialog).toBeVisible();
  await expect(
    highlights.dialog.getByText(/the highlights video is ready/i),
  ).toBeVisible({ timeout: RENDER_TIMEOUT_MS });
  await expect(
    highlights.dialog.getByRole("button", { name: /make a different one/i }),
  ).toBeVisible();
  await highlights.close.click();
  await expect(highlights.dialog).toBeHidden();
  expect(exportPosts).toEqual([]);

  // Asking for a clip renders that one.
  await renderFirst.click();
  await expect(renderFirst).toBeHidden();
  await expect(
    page.getByRole("link", { name: /^download clip 1$/i }),
  ).toBeVisible({ timeout: RENDER_TIMEOUT_MS });
  // One request in backend mode; the browser mock answers in the page, with no requests.
  expect(exportPosts.length).toBeLessThanOrEqual(1);
  if (process.env.E2E_API_ORIGIN?.trim()) expect(exportPosts).toHaveLength(1);
});
