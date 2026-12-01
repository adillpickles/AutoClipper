import { expect, test, type Page } from "@playwright/test";

import { freshVodUrl, highlightedJobId, startAnalysis } from "./flows";
import { RESULTS_URL, resultsPage } from "./selectors";
import { timelineView } from "./selectors/timeline";

// The Timeline view of a finished job (#309): a large player above the scrub track that follows
// it both ways, magnetic snapping to the top moments while dragging, and the moment list.
// Mock data plays the sample video; Twitch's player is never loaded in mock mode.

/** Start a new analysis and open its results once it's done. */
async function openFinishedResults(page: Page): Promise<void> {
  await page.goto("/");
  const landed = await startAnalysis(page, freshVodUrl());
  if (landed === "library") {
    await page.goto(`/jobs/${highlightedJobId(page)}/results`);
  }
  await page.waitForURL(RESULTS_URL);
  await expect(resultsPage(page).count).toBeVisible({ timeout: 90_000 });
}

/**
 * Wait until the player has settled on what it plays: `true` once its video has loaded, `false`
 * when it has no video (the frame then says why).
 */
async function settledPlayer(page: Page): Promise<boolean> {
  const timeline = timelineView(page);
  let state = "waiting";
  await expect
    .poll(
      async () => {
        const mode = await timeline.player.getAttribute("data-mode");
        if (mode === "none") return (state = "none");
        // `evaluateAll` doesn't wait for the video: it may be gone (dropped as unplayable).
        const ready = await timeline.playerVideo.evaluateAll(
          (videos) =>
            (videos[0] as HTMLVideoElement | undefined)?.readyState ?? 0,
        );
        return (state = ready >= 1 ? "file" : "waiting");
      },
      { timeout: 30_000 },
    )
    .not.toBe("waiting");
  return state === "file";
}

test("timeline: the player follows the scrub, snaps to top moments and opens clips", async ({
  page,
}) => {
  const thirdParty: string[] = [];
  page.on("request", (request) => {
    if (/twitch\.tv|ttvnw\.net|jtvnw\.net/i.test(request.url())) {
      thirdParty.push(request.url());
    }
  });

  await openFinishedResults(page);
  const timeline = timelineView(page);
  await timeline.show.click();

  // Mock data plays the sample video and says why the Twitch VOD isn't loaded. Without the
  // sample files (`npm run mock-media` needs FFmpeg, which CI's browser-mock job doesn't install),
  // the player drops the file it can't load and says there is no video instead.
  const played = await settledPlayer(page);
  await expect(timeline.player.locator("..")).toContainText(/sample data/i);
  // It opens on the best moment.
  await expect(timeline.currentMoment).toBeVisible();
  await expect(timeline.openCurrentClip).toHaveAccessibleName("Open clip 1");

  // Dragging towards a top moment snaps the playhead to its start, and dragging on lets go.
  await timeline.track.scrollIntoViewIfNeeded();
  const box = (await timeline.track.boundingBox())!;
  const spans = await timeline.topSpans.evaluateAll((elements) =>
    elements.map((element) => ({
      id: element.getAttribute("data-span-id") ?? "",
      pct: Number(element.getAttribute("data-span-left-pct")),
    })),
  );
  // The start farthest from any other start, so its magnet is the only one in reach.
  const px = (pct: number) => box.x + (pct / 100) * box.width;
  const target = spans
    .map((span) => ({
      ...span,
      room: Math.min(
        ...spans
          .filter((other) => other.id !== span.id)
          .map((other) => Math.abs(px(other.pct) - px(span.pct))),
        Number.POSITIVE_INFINITY,
      ),
    }))
    .filter((span) => px(span.pct) - box.x > 60)
    .sort((a, b) => b.room - a.room)[0];
  expect(target).toBeTruthy();
  const startX = px(target.pct);
  const y = box.y + box.height / 2;
  await page.mouse.move(startX - 50, y);
  await page.mouse.down();
  await page.mouse.move(startX - 30, y, { steps: 3 });
  await expect(timeline.playhead).not.toHaveAttribute("data-snapped", "true");
  await page.mouse.move(startX - 6, y, { steps: 3 });
  await expect(timeline.playhead).toHaveAttribute("data-snapped", "true");
  await expect(timeline.span(target.id)).toHaveAttribute(
    "data-snapped",
    "true",
  );
  await page.mouse.move(startX + 60, y, { steps: 4 });
  await expect(timeline.playhead).not.toHaveAttribute("data-snapped", "true");
  await page.mouse.up();

  // Playing moves the playhead and the time (when there is a video to play).
  await timeline.track.focus();
  await page.keyboard.press("Home");
  await expect(timeline.time).toHaveText(/^0:00 \//);
  if (played) {
    await timeline.play.click();
    await expect(timeline.play).toHaveAccessibleName("Pause");
    await expect(timeline.time).not.toHaveText(/^0:00 \//, {
      timeout: 15_000,
    });
    await timeline.play.click();
    await expect(timeline.play).toHaveAccessibleName("Play");
  } else {
    await expect(timeline.play).toBeDisabled();
  }

  // The keyboard: Page Down jumps to the next top moment, Enter opens its clip.
  await timeline.track.focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("PageDown");
  await expect(timeline.track).toHaveAttribute(
    "aria-valuetext",
    /inside moment \d+/,
  );
  await page.keyboard.press("Enter");
  const results = resultsPage(page);
  await expect(results.clipDialog).toBeVisible();
  await expect(page).toHaveURL(/[?&]clip=/);
  await page.keyboard.press("Escape");
  await expect(results.clipDialog).toBeHidden();

  // A list row plays its moment; the player's bar opens its clip.
  await timeline.playMoment(1).click();
  await expect(timeline.playMoment(1)).toHaveAttribute("aria-current", "true");
  await expect(timeline.openCurrentClip).toHaveAccessibleName("Open clip 1");
  await timeline.openCurrentClip.click();
  await expect(results.clipDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(results.clipDialog).toBeHidden();

  // On a phone the player stays in view while the list scrolls under it, and nothing makes the
  // page wider than the screen.
  await page.setViewportSize({ width: 375, height: 812 });
  await timeline.list.scrollIntoViewIfNeeded();
  await expect(timeline.player).toBeInViewport();
  await expect(timeline.list).toBeInViewport();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);

  expect(thirdParty).toEqual([]);
});

test("timeline: opens with the player and the whole track on screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFinishedResults(page);
  const timeline = timelineView(page);

  // The results header and toolbar sit above the view: choosing the timeline brings the player
  // and the track on screen together, at a laptop's size and on a phone.
  for (const size of [
    { width: 1440, height: 900 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize(size);
    await timeline.showGrid.click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await timeline.show.click();
    await expect(timeline.track).toBeInViewport({ ratio: 1 });
    await expect(timeline.player).toBeInViewport({ ratio: 1 });
    await expect(timeline.play).toBeInViewport();
  }
});
