import { expect, test, type Page } from "@playwright/test";

import {
  RENDER_TEST_TIMEOUT_MS,
  RENDER_TIMEOUT_MS,
  freshVodUrl,
  highlightedJobId,
  openSetup,
  startAnalysis,
} from "./flows";
import {
  EDITOR_URL,
  LIBRARY_HIGHLIGHT_URL,
  RESULTS_URL,
  editorPage,
  resultsPage,
  setupPage,
} from "./selectors";

/** Requests can be watched on the network only against a real backend. */
const BACKEND = Boolean(process.env.E2E_API_ORIGIN?.trim());

// The clip editor on a phone. With a playable preview the trim region also shows the playback
// row and "Set start/end to playhead", which once made the page wider than the screen and
// pushed the bottom tool bar off it.

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 900 };

/** The page's width against the screen's: nothing may scroll sideways. */
async function expectNoSidewaysScroll(page: Page) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(innerWidth).toBe(PHONE.width);
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
}

/** The page's height against the screen's: on a phone the editor fits without scrolling. */
async function expectNoUpDownScroll(page: Page) {
  const { scrollHeight, innerHeight } = await page.evaluate(() => ({
    scrollHeight: document.documentElement.scrollHeight,
    innerHeight: window.innerHeight,
  }));
  expect(scrollHeight).toBeLessThanOrEqual(innerHeight);
}

/** Whether `box` lies inside the phone's screen. */
function onScreen(box: {
  x: number;
  y: number;
  width: number;
  height: number;
}) {
  return (
    box.x >= 0 &&
    box.y >= 0 &&
    box.x + box.width <= PHONE.width + 0.5 &&
    box.y + box.height <= PHONE.height + 0.5
  );
}

/**
 * The title reads as a heading, and Reset and Export are full-size buttons with room between
 * them and away from the window's corner.
 */
async function expectRoomyTopBar(page: Page) {
  const editor = editorPage(page);
  const fontSize = await editor.title.evaluate((heading) =>
    parseFloat(getComputedStyle(heading).fontSize),
  );
  expect(fontSize).toBeGreaterThanOrEqual(18);
  const reset = (await editor.reset.boundingBox())!;
  const exportBox = (await editor.exportButton.boundingBox())!;
  expect(reset.height).toBeGreaterThanOrEqual(40);
  expect(exportBox.height).toBeGreaterThanOrEqual(40);
  expect(exportBox.width).toBeGreaterThanOrEqual(96);
  expect(exportBox.x - (reset.x + reset.width)).toBeGreaterThanOrEqual(8);
  const { innerWidth } = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
  }));
  expect(innerWidth - (exportBox.x + exportBox.width)).toBeGreaterThanOrEqual(
    20,
  );
  expect(exportBox.y).toBeGreaterThanOrEqual(8);
}

/**
 * On a phone the clip's title keeps a readable width beside the actions, also while the clip
 * exports, and a title too long for one line shows on two rather than being cut at one.
 */
async function expectPhoneTitleRoom(page: Page) {
  const title = page.getByTestId("clip-title");
  const { cut, lines, width } = await title.evaluate((element) => {
    const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
    return {
      // Cut short: across (on one line) or down (past the second line).
      cut:
        element.scrollWidth > element.clientWidth + 1 ||
        element.scrollHeight > element.clientHeight + 1,
      lines: element.clientHeight / lineHeight,
      width: element.getBoundingClientRect().width,
    };
  });
  // A title that shows whole needs no more room; a longer one gets two lines of at least 84px
  // (with every status chip the top bar can show, a server's setup warning included).
  if (cut) {
    expect(width).toBeGreaterThanOrEqual(84);
    expect(lines).toBeGreaterThan(1.9);
  }
}

test("the clip editor fits a phone screen with a playable preview", async ({
  page,
}) => {
  test.setTimeout(RENDER_TEST_TIMEOUT_MS);
  await page.goto("/");
  expect(await startAnalysis(page, freshVodUrl())).toBe("library");
  await page.goto(`/jobs/${highlightedJobId(page)}`);
  await page.waitForURL(RESULTS_URL);
  const results = resultsPage(page);
  await expect(results.count).toBeVisible({ timeout: 90_000 });

  // Hold the preview video's request open from here on. The editor then treats the preview as
  // playable, as it does while a real video loads, so the check needs neither the sample
  // videos (not in CI's browser mock) nor the browser's video codecs.
  await page.route(
    () => true,
    (route) =>
      route.request().resourceType() === "media" ? undefined : route.fallback(),
  );

  await results.editClip(1).click();
  await page.waitForURL(EDITOR_URL);
  const editor = editorPage(page);
  const chatLane = page.getByTestId("timeline-chat");

  // On a desktop the timeline's last lane keeps some room above the window's bottom edge.
  await page.setViewportSize(DESKTOP);
  await expect(editor.canvas).toBeVisible();
  await expect(chatLane).toBeVisible();
  const chat = await chatLane.boundingBox();
  expect(chat && chat.y + chat.height).toBeLessThanOrEqual(DESKTOP.height - 16);
  await expectRoomyTopBar(page);

  await page.setViewportSize(PHONE);
  await expect(editor.canvas).toBeVisible();
  await expectPhoneTitleRoom(page);
  await expect(editor.setStartToPlayhead).toBeVisible();
  await expectNoSidewaysScroll(page);

  // The trimmed range opens in view: once the timeline has answered (its span can move the
  // clip after the first layout), both trim handles sit in the lanes' visible part.
  await expect(editor.filmstrip).not.toHaveAttribute("data-status", "loading", {
    timeout: 30_000,
  });
  await expect
    .poll(async () => {
      const lanes = await editor.timelineScroller.boundingBox();
      const handles = await Promise.all([
        editor.trimStart.boundingBox(),
        editor.trimEnd.boundingBox(),
      ]);
      return (
        lanes !== null &&
        handles.every((box) => {
          if (!box) return false;
          const middle = box.x + box.width / 2;
          return middle >= lanes.x && middle <= lanes.x + lanes.width;
        })
      );
    })
    .toBe(true);
  // Everything fits above the bottom tool bar, with no scrolling, and no ruler label is cut
  // off at the scroller's edge.
  await expectNoUpDownScroll(page);
  const lanes = (await editor.timelineScroller.boundingBox())!;
  for (const label of await page.getByTestId("ruler-label").all()) {
    const box = (await label.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(lanes.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(lanes.x + lanes.width + 0.5);
  }

  // The bottom tool bar sits on the screen, and its sheets open above it.
  const strip = await editor.toolStrip.boundingBox();
  expect(strip && onScreen(strip)).toBe(true);
  const captionsTool = editor.tool(/^captions$/i);
  await captionsTool.click();
  const sheet = editor.toolPanel(/^captions$/i);
  await expect(sheet).toBeVisible();
  // Focus moves into the sheet, so the timeline's keys don't act behind it.
  await expect(sheet).toBeFocused();
  const startBefore = await editor.trimStart.getAttribute("aria-valuenow");
  await page.keyboard.press("i");
  await expect(editor.trimStart).toHaveAttribute(
    "aria-valuenow",
    startBefore ?? "",
  );
  const sheetBox = await sheet.boundingBox();
  expect(sheetBox && onScreen(sheetBox)).toBe(true);
  await expectNoSidewaysScroll(page);
  // Escape closes it and puts focus back on the tool that opened it.
  await sheet.getByRole("switch").focus();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(captionsTool).toBeFocused();

  // Crop mode: the source frame and the live preview fit too.
  await editor.layout.click();
  await editor.layoutOption(/^split facecam$/i).click();
  await editor.crop.click();
  await expect(editor.cropFrame).toBeVisible();
  const frame = await editor.cropFrame.boundingBox();
  expect(frame && frame.x >= 0 && frame.x + frame.width <= PHONE.width).toBe(
    true,
  );
  await expectNoSidewaysScroll(page);

  // The boxes meet at the facecam's right edge. Touching the gameplay box puts its corner
  // handles on top, so its bottom-left one can be grabbed there, and the facecam box itself
  // can still be touched.
  const gameplay = editor.cropBox(/^gameplay box$/i);
  const facecam = editor.cropBox(/^facecam box$/i);
  await gameplay.click();
  await expect(gameplay).toBeFocused();
  const corner = await editor.cropHandle("main", "sw").boundingBox();
  expect(corner).not.toBeNull();
  const topmost = await page.evaluate(
    ({ x, y }) =>
      document
        .elementFromPoint(x, y)
        ?.closest("[data-crop-handles]")
        ?.getAttribute("data-crop-handles") ?? null,
    { x: corner!.x + corner!.width / 2, y: corner!.y + corner!.height / 2 },
  );
  expect(topmost).toBe("main");
  await facecam.click();
  await expect(facecam).toBeFocused();
  // Screen share's screen box starts as the whole frame, around the facecam box: focusing it
  // must not cover the facecam box.
  await editor.layout.click();
  await editor.layoutOption(/^screen share$/i).click();
  await editor.cropBox(/^screen box$/i).click({ position: { x: 4, y: 40 } });
  await expect(editor.cropBox(/^screen box$/i)).toBeFocused();
  await facecam.click();
  await expect(facecam).toBeFocused();
  await editor.crop.click();

  // After an export the top bar also holds the download and Share; the rank and title keep
  // some room and nothing in the bar leaves the screen.
  await editor.exportButton.click();
  // While it exports, the compact progress pill leaves the title its room.
  await expect(page.getByTestId("export-progress")).toBeVisible();
  await expectPhoneTitleRoom(page);
  await expect(editor.download).toBeVisible({ timeout: RENDER_TIMEOUT_MS });
  const heading = await editor.title.boundingBox();
  expect(heading && heading.width >= 24).toBe(true);
  for (const control of await page
    .getByRole("banner")
    .locator("a, button")
    .all()) {
    if (!(await control.isVisible())) continue;
    const box = await control.boundingBox();
    expect(box && onScreen(box)).toBe(true);
  }
  await expectNoSidewaysScroll(page);
});

test("a job's caption colours reach its clips, and an untouched export is the automatic clip", async ({
  page,
}) => {
  test.setTimeout(RENDER_TEST_TIMEOUT_MS);
  await page.setViewportSize(DESKTOP);
  await page.goto("/");
  await openSetup(page, freshVodUrl());

  // Green text at the top, chosen for this VOD under Customise (when the server can caption).
  const setup = setupPage(page);
  await setup.customiseToggle.click();
  const colours = setup.customise.getByRole("group", {
    name: /^caption colours and placement$/i,
  });
  // Settled first: the colours, the reason they need a newer server, or captions off (a server
  // that can't caption), so the check below never skips the colours just for being early.
  const captionsSwitch = setup.customise.getByRole("switch", {
    name: /^captions$/i,
  });
  await expect(captionsSwitch).toBeVisible();
  if ((await captionsSwitch.getAttribute("aria-checked")) === "true") {
    await expect(
      colours.or(setup.customise.getByTestId("caption-options-unsupported")),
    ).toBeVisible();
  }
  const captioned = await colours.isVisible();
  if (captioned) {
    await colours
      .getByRole("radiogroup", { name: /^text$/i })
      .getByRole("radio", { name: /^green$/i })
      .click();
    await colours.getByRole("radio", { name: /^top$/i }).click();
  }
  await setup.findMoments.click();
  await page.waitForURL(
    (url) =>
      LIBRARY_HIGHLIGHT_URL.test(url.pathname + url.search) ||
      RESULTS_URL.test(url.pathname),
  );
  if (!RESULTS_URL.test(new URL(page.url()).pathname)) {
    await page.goto(`/jobs/${highlightedJobId(page)}`);
  }
  await page.waitForURL(RESULTS_URL);
  const results = resultsPage(page);
  await expect(results.count).toBeVisible({ timeout: 90_000 });
  await results.editClip(1).click();
  await page.waitForURL(EDITOR_URL);
  const editor = editorPage(page);
  await expect(editor.canvas).toBeVisible();

  // The canvas shows the job's look: the sample at the top, in green.
  if (captioned) {
    const sample = page.getByTestId("caption-sample");
    await expect(sample.locator("[data-caption-edge]")).toHaveAttribute(
      "data-caption-edge",
      "top",
    );
    await expect(sample.locator("[data-sample-style]")).toHaveCSS(
      "color",
      "rgb(74, 222, 128)",
    );
  }

  // Exported untouched, it asks for exactly the automatic render, which the server hands back:
  // every export posted from here on is answered 200 (a match), never 201 (a new render).
  const candidateId = decodeURIComponent(
    new URL(page.url()).pathname.split("/").pop() ?? "",
  );
  const posted: { status: number; body: Record<string, unknown> }[] = [];
  page.on("response", (response) => {
    const request = response.request();
    if (
      request.method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/api/v1/exports") &&
      (request.postDataJSON() as { candidate_id?: string })?.candidate_id ===
        candidateId
    ) {
      posted.push({
        status: response.status(),
        body: request.postDataJSON() as Record<string, unknown>,
      });
    }
  });
  await expect(editor.exportButton).toBeEnabled({ timeout: 60_000 });
  await editor.exportButton.click();
  await expect(editor.download).toBeVisible({ timeout: RENDER_TIMEOUT_MS });
  if (BACKEND) {
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.map((entry) => entry.status)).toEqual(posted.map(() => 200));
    const sent = posted[posted.length - 1].body;
    if (captioned && sent.captions === true) {
      expect(sent.caption_options).toEqual({
        text_color: "#4ADE80",
        stroke_color: null,
        highlight_color: null,
        placement: "top",
      });
    }
  }
});
