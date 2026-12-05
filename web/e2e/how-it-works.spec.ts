import { expect, test } from "@playwright/test";

import { findMoments, freshVodUrl } from "./flows";

// `/how-it-works` (#354): real Chromium verification at 375 px phone width for first-tap chart
// marker selection, image-role separation, compact keyboard controls, and ?job=<id> deep linking.

test("first tap, keyboard controls, role=img separation and ?job= work at 375 px", async ({
  page,
}) => {
  await page.goto("/");
  const { jobId } = await findMoments(page, freshVodUrl());
  await expect(page.getByText(/Top \d+/)).toBeVisible({ timeout: 60_000 });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/how-it-works?job=${encodeURIComponent(jobId)}`);

  await expect(
    page.getByRole("heading", { name: "How AutoClipper finds moments" }),
  ).toBeVisible();
  await expect(page.getByTestId("score-curve-chart")).toBeVisible();

  // No horizontal overflow at 375 px.
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);

  // Neither chart places interactive buttons or selects inside role="img".
  await expect(
    page.getByTestId("signals-curve-image").locator("button, select"),
  ).toHaveCount(0);
  await expect(
    page.getByTestId("score-curve-image").locator("button, select"),
  ).toHaveCount(0);

  // First tap on the displayed center of a viewer-moment diamond selects it and KEEPS the readout.
  const firstMoment = page.getByTestId("viewer-moment-marker").first();
  await firstMoment.scrollIntoViewIfNeeded();
  const momentBox = await firstMoment.boundingBox();
  expect(momentBox).not.toBeNull();
  await page.mouse.click(
    momentBox!.x + momentBox!.width / 2,
    momentBox!.y + momentBox!.height / 2,
  );
  const signalsReadout = page.getByTestId("signals-marker-readout");
  await expect(signalsReadout).toContainText("Viewer-clip moment #");
  await expect(page.getByTestId("signals-marker-clear")).toBeVisible();

  // First tap on the displayed center of the suppressed snapped peak dot selects that exact dot.
  const suppressedPeak = page.getByTestId("suppressed-peak").first();
  await suppressedPeak.scrollIntoViewIfNeeded();
  const peakBox = await suppressedPeak.boundingBox();
  expect(peakBox).not.toBeNull();
  await page.mouse.click(
    peakBox!.x + peakBox!.width / 2,
    peakBox!.y + peakBox!.height / 2,
  );
  const scoreReadout = page.getByTestId("score-peak-readout");
  await expect(scoreReadout).toContainText("Suppressed snapped peak");

  // Compact keyboard controls step through peaks cleanly without per-dot tab stops.
  const prevBtn = page.getByTestId("score-peak-prev");
  const nextBtn = page.getByTestId("score-peak-next");
  const clearBtn = page.getByTestId("score-peak-clear");
  const select = page.getByTestId("score-peak-select");
  await prevBtn.focus();
  await page.keyboard.press("Tab");
  await expect(nextBtn).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(scoreReadout).toContainText("Kept snapped peak window");
  await page.keyboard.press("Tab");
  await expect(clearBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(select).toBeFocused();

  // Exact pipeline counts + honest split badge.
  await expect(page.getByText("4 smoothed maxima")).toBeVisible();
  await expect(page.getByText("4 snapped peak windows")).toBeVisible();
  await expect(page.getByText("3 kept peaks")).toBeVisible();
  await expect(page.getByText("Held out by streamer")).toBeVisible();
});
