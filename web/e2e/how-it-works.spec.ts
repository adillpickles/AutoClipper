import { expect, test } from "@playwright/test";

import { findMoments, freshVodUrl } from "./flows";

// `/how-it-works` (#354) in a real browser at phone width: the three stages of one finished
// analysis, taps on the chart, touch-sized controls, no sideways scroll and the collapsed math.

test("explains a finished analysis at 375 px", async ({ page }) => {
  await page.goto("/");
  await findMoments(page, freshVodUrl());
  await expect(page.getByText(/Top \d+/)).toBeVisible({ timeout: 60_000 });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/how-it-works");

  await expect(
    page.getByRole("heading", { level: 1, name: "How it works" }),
  ).toBeVisible();
  await expect(page.getByTestId("hero-visual")).toBeVisible();
  await expect(page.getByTestId("stage-line")).toHaveText(
    /^Cut into \d+ pieces/,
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
