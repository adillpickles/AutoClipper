import { expect, test, type Page } from "@playwright/test";

import { channelsPage, startPage } from "./selectors";

test("tracks a channel and queues two of its VODs from select mode", async ({
  page,
}) => {
  // Against the backend mock, VODs of its own (the shared ones may all have jobs by now).
  await ownVods(page);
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

test("tracks a YouTube channel next to a Twitch one and processes a video", async ({
  page,
}) => {
  await page.goto("/channels");
  const channels = channelsPage(page);
  await channels.channelInput.fill("@unknown_channel");
  await channels.track.click();
  await expect(page.getByText(/no youtube channel/i)).toBeVisible();

  await channels.channelInput.fill("https://www.youtube.com/@MockVideos");
  await channels.track.click();
  await page.waitForURL(
    (url) => url.searchParams.get("channel") === "yt:UCMockVideos000000000000",
  );
  await expect(channels.tiles).toHaveCount(4);
  await expect(channels.tiles.first()).toContainText(/ago · Live stream/);
  await expect(page.getByRole("switch")).toHaveCount(0);

  await channels.tiles
    .first()
    .getByRole("button", { name: /^Process / })
    .click();
  await expect(
    channels.tiles.first().getByRole("link").first(),
  ).toHaveAttribute("href", /^\/jobs\//);

  // The same name without the @ is a Twitch channel, listed on its own.
  await page.goto("/channels?channel=mock_videos&track=1");
  await expect(channels.channel(/^mock_videos/)).toBeVisible();
  await expect(channels.channel("Mock Videos on YouTube")).toBeVisible();
});

test("the start page's channel link tracks the channel once", async ({
  page,
}) => {
  await page.goto("/");
  const start = startPage(page);
  await start.vodInput.fill("https://www.twitch.tv/user_002");
  await start.submit.click();

  // The box asks to track it; the page drops the flag once it has.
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

/**
 * Against the backend mock every test shares one server, and every mock channel lists the same
 * five VODs, so a test that queues them would leave the others none to queue. These tests give
 * the listing VOD IDs of their own there (the mock analyzes any ID), and their jobs render
 * nothing by themselves, so they don't fill the render queue other tests wait on (§ 6.1a). In
 * the browser mock each test has its own store already.
 */
async function ownVods(page: Page) {
  if (!process.env.E2E_API_ORIGIN) return;
  const prefix = `93${String(Date.now()).slice(-5)}${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`;
  await page.route(/\/api\/v1\/channels\/vods/, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body = (await response.json()) as {
      vods: Array<Record<string, unknown>>;
    };
    body.vods = body.vods.map((vod, index) => {
      const id = `${prefix}${index}`;
      return {
        ...vod,
        video_id: id,
        url: `https://www.twitch.tv/videos/${id}`,
        analyzed: false,
        last_job_id: null,
        active_job_id: null,
      };
    });
    await route.fulfill({ response, json: body });
  });
  await page.route(
    (url) => url.pathname === "/api/v1/jobs",
    async (route) => {
      const request = route.request();
      if (request.method() !== "POST") {
        await route.continue();
        return;
      }
      const body = request.postDataJSON() as Record<string, unknown>;
      await route.continue({
        postData: JSON.stringify({
          ...body,
          outputs: { clips: false, highlights: false },
        }),
      });
    },
  );
}

/** Track `login` from the empty page and wait for its grid. */
async function trackAndOpen(page: Page, login: string) {
  await page.goto("/channels");
  const channels = channelsPage(page);
  await channels.channelInput.fill(login);
  await channels.track.click();
  await page.waitForURL(
    (url) =>
      url.pathname === "/channels" &&
      url.searchParams.get("channel") === login &&
      !url.searchParams.has("track"),
  );
  await expect(channels.tiles.first()).toBeVisible();
  return channels;
}

const JOB_PAGE = /^\/jobs\/[^/]+\/results$/;

test("every tile leads somewhere, and one click processes a VOD", async ({
  page,
}) => {
  await ownVods(page);
  const channels = await trackAndOpen(page, "user_004");

  // Not processed: the tile opens the setup page, its round button processes it now.
  const first = channels.tiles.first();
  await expect(first.getByRole("link")).toHaveAttribute(
    "href",
    /^\/new\?vod=\d+$/,
  );
  await first.hover();
  await first.getByRole("button", { name: /^process /i }).click();

  // Queued: the tile opens the job's page from now on, and shows where it is.
  await expect(first.getByRole("link")).toHaveAttribute("href", JOB_PAGE);
  await expect(first.getByRole("button", { name: /^process /i })).toHaveCount(
    0,
  );
  await first.getByRole("link").click();
  await page.waitForURL(/\/jobs\/[^/]+\/results$/);
});

test("Process all says how many it queues, then queues each VOD once", async ({
  page,
}) => {
  await ownVods(page);
  const channels = await trackAndOpen(page, "user_005");

  await channels.processAll.click();
  await expect(channels.processAllDialog).toBeVisible();
  await expect(channels.processAllDialog).toContainText(/process \d+ vods\?/i);
  await expect(channels.processAllDialog).toContainText(
    /run one after another/i,
  );
  await channels.confirmProcessAll.click();

  // Nothing left to queue, on this visit or the next.
  await expect(channels.processAll).toHaveAttribute("aria-disabled", "true");
  await expect(channels.processButtons).toHaveCount(0);
  // Every VOD with no analysis now opens its job.
  await expect(channels.tiles.locator('a[href^="/new"]')).toHaveCount(
    process.env.E2E_API_ORIGIN ? 0 : 1, // the browser mock's VOD analyzed outside the app
  );
  await page.reload();
  await expect(channels.tiles.first()).toBeVisible();
  await expect(channels.processAll).toHaveAttribute("aria-disabled", "true");
});

test("auto-process queues a channel's new VODs while the app is open", async ({
  page,
}) => {
  await ownVods(page);
  const channels = await trackAndOpen(page, "user_006");

  // On: only VODs published from now on are queued, so nothing happens yet.
  await expect(channels.autoSwitch).toHaveAttribute("aria-checked", "false");
  await channels.autoSwitch.click();
  await expect(channels.autoSwitch).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("Runs while AutoClipper is open")).toBeVisible();
  await expect(channels.processButtons.first()).toBeAttached();

  // Days pass and the channel streams again: here, every listed VOD becomes "new".
  await page.evaluate(() => {
    const key = "autoclipper.tracked-channels";
    const list = JSON.parse(localStorage.getItem(key) ?? "[]") as Array<{
      auto_process: { since: string; after: string | null } | null;
    }>;
    for (const entry of list) {
      if (entry.auto_process) entry.auto_process.after = "2000-01-01T00:00:00Z";
    }
    localStorage.setItem(key, JSON.stringify(list));
    // …and no check has run since.
    localStorage.removeItem("autoclipper.auto-process.last-check");
  });

  // The checker runs in the app shell, on any page: shortly after the app opens, a few at a time.
  await page.goto("/library");
  await expect(
    page.getByText(/^Queued 3 new VODs from user_006\.$/),
  ).toBeVisible({
    timeout: 45_000,
  });

  await page.goto("/channels?channel=user_006");
  await expect(channels.tiles.first()).toBeVisible();
  await expect(channels.tiles.locator('a[href^="/jobs/"]')).toHaveCount(3);
  // Still on, and the next check queues the rest.
  await expect(channels.autoSwitch).toHaveAttribute("aria-checked", "true");
});
