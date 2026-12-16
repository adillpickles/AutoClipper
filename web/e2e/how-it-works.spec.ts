import { expect, test } from "@playwright/test";

import { findMoments, freshVodUrl } from "./flows";

// `/how-it-works` (#354) in a real browser at phone width: the three stages of one finished
// analysis, taps on the chart, touch-sized controls, no sideways scroll and the collapsed math.

test("explains a finished analysis at 375 px", async ({ page }) => {
  await page.goto("/");
  await findMoments(page, freshVodUrl());
  await expect(page.getByText(/Top \d+/)).toBeVisible({ timeout: 60_000 });

  await page.setViewportSize({ width: 375, height: 812 });
  // It's opened from Settings → Help, not the navigation: on a phone, the row of groups on top
  // jumps to Help.
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Settings groups" })
    .getByRole("link", { name: "Help", exact: true })
    .click();
  const howItWorks = page
    .getByRole("region", { name: "Help", exact: true })
    .getByRole("link", { name: /How it works/ });
  await expect(howItWorks).toBeInViewport();
  await howItWorks.click();
  await expect(page).toHaveURL(/\/how-it-works$/);

  await expect(
    page.getByRole("heading", { level: 1, name: "How it works" }),
  ).toBeVisible();
  await expect(page.getByTestId("hero-visual")).toBeVisible();

  // Tapping clip 1 opens its steps under the picture.
  await page
    .getByRole("button", { name: /^Clip 1 at .*: how it was picked/ })
    .click();
  const steps = page.getByRole("region", { name: "How clip 1 was picked" });
  await expect(steps).toBeVisible();
  await expect(steps).toContainText("#1: highest score");
  await page.getByRole("button", { name: "Close the steps" }).click();
  await expect(steps).toBeHidden();
  await expect(page.getByTestId("stage-line")).toHaveText(
    /^Cut into \d+ ten-second pieces\.$/,
  );

  // Every control is big enough to tap.
  for (const control of await page
    .locator("main")
    .locator('[role="radio"], button, a')
    .all()) {
    if (!(await control.isVisible())) continue;
    const box = await control.boundingBox();
    expect(box?.height ?? 0, await control.innerText()).toBeGreaterThanOrEqual(
      32,
    );
  }

  // A tap on the chart explains the piece under it.
  const chart = page.getByTestId("example-chart");
  await page.getByRole("radio", { name: "2 Score" }).click();
  await chart.scrollIntoViewIfNeeded();
  const box = (await chart.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await expect(page.getByTestId("example-readout")).toHaveText(/score -?\d/);

  // Pick: the clips, best first, each opening its Results pop-up.
  await page.getByRole("radio", { name: "3 Pick" }).click();
  const clips = page
    .getByRole("list", { name: "Clips, best first" })
    .getByRole("link");
  await expect(clips.first()).toHaveAttribute(
    "href",
    /^\/jobs\/[^/]+\/results\?clip=/,
  );

  // Under the hood opens on request, and its table fits the phone.
  await page.getByRole("button", { name: "Under the hood" }).click();
  const table = page.getByTestId("model-table");
  await expect(table).toBeVisible();
  const fits = await table.evaluate(
    (el) => el.scrollWidth <= el.clientWidth + 1,
  );
  expect(fits).toBe(true);

  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
});

// Ten clips bunched in one part of a long stream stack their markers into many rows. The rows
// get their own height, so at phone width both plots keep their height and no marker is cut off.
// The result is rewritten on its way from the backend, so this needs the backend variant.
test("keeps both plots and every marker at 375 px when clips bunch up", async ({
  page,
}) => {
  test.skip(
    !process.env.E2E_API_ORIGIN?.trim(),
    "rewrites the backend's result response",
  );
  await page.goto("/");
  await findMoments(page, freshVodUrl());
  await expect(page.getByText(/Top \d+/)).toBeVisible({ timeout: 60_000 });

  await page.route("**/api/v1/jobs/*/result", async (route) => {
    const response = await route.fetch();
    const result = await response.json();
    const duration = Math.max(7200, result.vod.duration_s);
    const first = result.candidates[0];
    result.vod.duration_s = duration;
    result.window_scores = null;
    result.candidates = Array.from({ length: 10 }, (_, i) => ({
      ...first,
      candidate_id: `c${String(i + 1).padStart(3, "0")}`,
      rank: i + 1,
      start_s: duration * 0.3 + i * 3,
      end_s: duration * 0.3 + i * 3 + 30,
    }));
    await route.fulfill({ response, json: result });
  });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/how-it-works");

  async function expectRoomy(plotId: string) {
    const plot = page.getByTestId(plotId);
    const chart = plot.locator("..");
    await chart.scrollIntoViewIfNeeded();
    const plotBox = (await plot.boundingBox())!;
    const svgBox = (await plot.locator("svg").boundingBox())!;
    expect(plotBox.height).toBeGreaterThanOrEqual(96);
    expect(svgBox.height).toBeGreaterThanOrEqual(96);
    const chartBox = (await chart.boundingBox())!;
    const markers = chart.locator("span", { hasText: /^\d+$/ });
    await expect(markers).toHaveCount(10);
    for (const marker of await markers.all()) {
      const box = (await marker.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(chartBox.y);
      expect(box.y + box.height).toBeLessThanOrEqual(
        plotBox.y + plotBox.height,
      );
      expect(box.y + box.height).toBeLessThanOrEqual(
        chartBox.y + chartBox.height,
      );
    }
  }

  await expect(page.getByRole("list", { name: "Top clips" })).toBeVisible();
  await expectRoomy("hero-plot");

  await page.getByRole("radio", { name: "3 Pick" }).click();
  await page.getByRole("radio", { name: "Whole stream" }).click();
  await expect(page.getByTestId("stage-line")).toHaveText(
    "The 10 best moments become clips.",
  );
  await expectRoomy("example-plot");
});
