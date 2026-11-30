import { expect, test, type Page } from "@playwright/test";

import { channelsPage, startPage } from "./selectors";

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

test("the start page's channel link tracks the channel once", async ({
  page,
}) => {
  await page.goto("/");
  const start = startPage(page);
  await start.vodInput.fill("https://www.twitch.tv/user_002");
  await start.submit.click();
  await start.channelLink.click();

  // The link asks to track it; the page drops the flag once it has.
  const channels = channelsPage(page);
  await page.waitForURL(/\/channels\?channel=user_002$/);
  await expect(channels.channel(/user_002/i)).toHaveAttribute(
    "aria-current",
    "page",
  );

  // Untracked from "All", then Back to its URL (and Back past the start page and Forward
  // again): the links' entries no longer carry the flag, so nothing tracks it.
  await channels.all.click();
  await page.waitForURL((url) => url.pathname === "/channels" && !url.search);
  await channels.channel(/user_002/i).hover();
  await channels.untrack(/user_002/i).click();
  await expect(channels.bar).toBeHidden();
  await page.goBack();
  await page.waitForURL(/\/channels\?channel=user_002$/);
  await expect(channels.channelInput).toHaveValue("user_002");
  await expect(channels.bar).toBeHidden();
  await page.goBack();
  await page.waitForURL((url) => url.pathname === "/");
  await page.goForward();
  await page.waitForURL(/\/channels\?channel=user_002$/);
  await expect(channels.channelInput).toHaveValue("user_002");
  await expect(channels.bar).toBeHidden();
});

test("Back to a channel another tab untracked doesn't track it again (#286)", async ({
  page,
  context,
}) => {
  // Tab A: track two channels, open one, then "All".
  await page.goto("/channels");
  const a = channelsPage(page);
  for (const login of ["user_001", "user_003"]) {
    if (await a.bar.isVisible()) {
      await a.addChannel.click();
    }
    await a.channelInput.fill(login);
    await a.track.click();
    await page.waitForURL(new RegExp(`channel=${login}$`));
  }
  await a.channel(/user_001/i).click();
  await page.waitForURL(/\/channels\?channel=user_001$/);
  await a.all.click();
  await page.waitForURL((url) => url.pathname === "/channels" && !url.search);

  // Tab B untracks user_001.
  const other = await context.newPage();
  await other.goto("/channels");
  const b = channelsPage(other);
  await b.channel(/user_001/i).hover();
  await b.untrack(/user_001/i).click();
  await expect(b.channel(/user_001/i)).toHaveCount(0);
  await other.close();

  // Tab A: Back to `?channel=user_001` offers the field and tracks nothing.
  await expect(a.channel(/user_001/i)).toHaveCount(0);
  await page.goBack();
  await page.waitForURL(/\/channels\?channel=user_001$/);
  await expect(a.channelInput).toHaveValue("user_001");
  await expect(a.track).toHaveText(/^track$/i);
  await expect(a.channel(/user_001/i)).toHaveCount(0);
  // "All" isn't showing, so it isn't marked.
  await expect(a.all).not.toHaveAttribute("aria-current", "page");
});

const LONG_TITLE =
  "[687/730] HAPPY THANKSGIVING REACTING TO EVERYTHING WITH CHAT ALL NIGHT LONG UNTIL THE SUN COMES UP AGAIN !drops !merch !discord";

async function expectNoSidewaysScroll(page: Page) {
  const widths = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    window: window.innerWidth,
  }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.window);
}

for (const width of [1440, 375]) {
  test(`long VOD titles don't widen the page at ${width}px`, async ({
    page,
  }) => {
    // The browser mock lists `long_titles` with real-length titles; against the backend mock
    // the listing is lengthened here.
    await page.route(/\/api\/v1\/channels\/vods/, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as {
        vods: Array<{ title: string }>;
      };
      body.vods = body.vods.map((vod) => ({
        ...vod,
        title: `${LONG_TITLE} ${vod.title}`,
      }));
      await route.fulfill({ response, json: body });
    });
    await page.setViewportSize({ width, height: width > 400 ? 900 : 812 });
    await page.goto("/channels?channel=long_titles&track=1");
    await page.waitForURL(/\/channels\?channel=long_titles$/);
    const channels = channelsPage(page);
    await expect(channels.tiles.first()).toContainText("HAPPY THANKSGIVING");
    await expectNoSidewaysScroll(page);

    await channels.all.click();
    await page.waitForURL((url) => url.pathname === "/channels" && !url.search);
    await expect(channels.tiles.first()).toContainText("HAPPY THANKSGIVING");
    await expectNoSidewaysScroll(page);
  });
}
