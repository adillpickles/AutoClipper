import { expect, test } from "@playwright/test";

import { channelsPage } from "./selectors";

test("tracks a channel and queues two of its VODs from select mode", async ({
  page,
}) => {
  await page.goto("/channels");
  const channels = channelsPage(page);

  // A failed lookup shows under the field and tracks nothing.
  await channels.channelInput.fill("unknown_channel");
  await channels.track.click();
  await expect(page.getByText(/no twitch channel/i)).toBeVisible();
  await expect(channels.bar).toBeHidden();

  await channels.channelInput.fill("twitch.tv/user_001");
  await channels.track.click();
  await page.waitForURL(/\/channels\?channel=user_001$/);
  await expect(channels.channel(/user_001/i)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(channels.tiles.first()).toBeVisible();

  // Checkboxes only appear in select mode, and Escape leaves it.
  await expect(channels.checkboxes).toHaveCount(0);
  await channels.selectToggle.click();
  await expect(channels.checkboxes.first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(channels.checkboxes).toHaveCount(0);

  await channels.selectToggle.click();
  await channels.checkboxes.nth(0).check();
  await channels.checkboxes.nth(1).check();
  await expect(channels.selection).toContainText("2 selected");
  await channels.analyze.click();

  // Queued: select mode ends and both tiles now open their job.
  await expect(channels.selection).toBeHidden();
  await expect(channels.checkboxes).toHaveCount(0);
  for (const index of [0, 1]) {
    await expect(channels.tiles.nth(index).getByRole("link")).toHaveAttribute(
      "href",
      /^\/jobs\//,
    );
  }

  // "All" shows the channel as a row with "View all".
  await channels.channel(/^all$/i).click();
  await page.waitForURL((url) => url.pathname === "/channels" && !url.search);
  await expect(
    page.getByRole("link", { name: /view all from user_001/i }),
  ).toBeVisible();

  // Untracking sticks: Back to the channel's `?channel=` page offers the field filled in and
  // tracks nothing until "Track" is pressed.
  await channels.channel(/user_001/i).hover();
  await channels.untrack(/user_001/i).click();
  await expect(channels.bar).toBeHidden();
  await page.goBack();
  await page.waitForURL(/\/channels\?channel=user_001$/);
  await expect(channels.channelInput).toHaveValue("user_001");
  await expect(channels.track).toHaveText(/^track$/i);
  await expect(channels.bar).toBeHidden();
  await channels.track.click();
  await expect(channels.channel(/user_001/i)).toHaveAttribute(
    "aria-current",
    "page",
  );
});
