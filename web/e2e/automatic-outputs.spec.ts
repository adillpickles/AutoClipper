import { expect, test } from "@playwright/test";

import {
  RENDER_TEST_TIMEOUT_MS,
  RENDER_TIMEOUT_MS,
  freshVodUrl,
  highlightedJobId,
  openSetup,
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
