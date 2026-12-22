import { expect, test, type Page } from "@playwright/test";

import { findMoments, freshVodUrl } from "./flows";
import { editorPage, resultsPage } from "./selectors";

// AutoClipper's own Windows window has no title bar: the page draws its buttons. They have to
// take a real mouse click whatever is open, which fails here when something lies over them.

const BUTTONS = ["Minimize", "Maximize", "Close"];

/** Open every page as that window does: marked before its first paint, with someone listening. */
async function inWindow(page: Page) {
  await page.addInitScript(() => {
    const words: string[] = [];
    Object.assign(window, {
      words,
      chrome: { webview: { postMessage: (word: string) => words.push(word) } },
    });
    const mark = () =>
      document.documentElement?.setAttribute("data-window", "windows");
    mark();
    new MutationObserver((_, observer) => {
      if (!document.documentElement) return;
      mark();
      observer.disconnect();
    }).observe(document, { childList: true });
  });
}

async function pressWindowButtons(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { words: string[] }).words.length = 0;
  });
  const controls = page.locator("[data-window-controls]");
  for (const name of BUTTONS) {
    // Dialogs hide the rest of the page from screen readers, so not by role.
    await controls.locator("button", { hasText: name }).click();
  }
  expect(
    await page.evaluate(() => (window as unknown as { words: string[] }).words),
  ).toEqual(["minimize", "maximize", "close"]);
  // They end in the window's very corner: the mouse can be thrown there.
  const width = page.viewportSize()!.width;
  await expect(controls).toHaveJSProperty("offsetTop", 0);
  const box = (await controls.boundingBox())!;
  expect(box.x + box.width).toBe(width);
}

test.beforeEach(({ page }) => inWindow(page));

for (const size of [
  { width: 1360, height: 860 },
  { width: 744, height: 512 },
]) {
  test(`the window's buttons take the mouse on every page at ${size.width}x${size.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    for (const path of [
      "/",
      "/channels",
      "/library",
      "/settings",
      "/how-it-works",
      "/nothing-here",
    ]) {
      await page.goto(path);
      await pressWindowButtons(page);
    }
  });

  test(`they stay on top of the setup page, a clip and the editor at ${size.width}x${size.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await page.goto("/");
    await findMoments(page, freshVodUrl());
    await pressWindowButtons(page);
    const results = resultsPage(page);
    await expect(results.openClip(1)).toBeVisible({ timeout: 60_000 });
    await results.openClip(1).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await pressWindowButtons(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();

    await page.goto(new URL(page.url()).pathname + "/c001");
    const editor = editorPage(page);
    await expect(editor.exportButton).toBeVisible();
    await pressWindowButtons(page);
    // The editor's own buttons are in the same row and still work.
    await editor.exportButton.click({ trial: true });
    const bar = page.locator(".editor-bar");
    await expect(bar).toHaveCSS("height", "48px");
    // In a browser the editor's bar is taller than the other pages' 48px.
    await page.evaluate(() =>
      document.documentElement.removeAttribute("data-window"),
    );
    await expect(bar).toHaveCSS("height", "64px");
    await page.setViewportSize({ width: 375, height: 700 });
    await expect(bar).toHaveCSS("height", "56px");
  });
}

test("the window's buttons stay on top of the drawer", async ({ page }) => {
  await page.setViewportSize({ width: 744, height: 512 });
  await page.goto("/");
  await page.getByRole("button", { name: /open navigation/i }).click();
  await expect(page.getByRole("dialog", { name: /navigation/i })).toBeVisible();
  await pressWindowButtons(page);
});

test("the close button turns red under the mouse, the others don't", async ({
  page,
}) => {
  await page.goto("/");
  const color = async (word: string) => {
    const button = page.locator(`[data-window-button="${word}"]`);
    await button.hover();
    // Past the short fade.
    await expect
      .poll(() =>
        button.evaluate((it) =>
          it.getAnimations().length
            ? "fading"
            : getComputedStyle(it).backgroundColor,
        ),
      )
      .not.toMatch(/fading|rgba\(0, 0, 0, 0\)/);
    return button.evaluate((it) => getComputedStyle(it).backgroundColor);
  };
  expect(await color("close")).toBe("rgb(196, 43, 28)");
  expect(await color("minimize")).toBe("rgba(255, 255, 255, 0.09)");
  expect(await color("maximize")).toBe("rgba(255, 255, 255, 0.09)");
});

test("the window's buttons are there when even the layout failed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    // The page's scroll bar, in the root layout, needs one.
    Object.assign(window, {
      ResizeObserver: class {
        constructor() {
          throw new Error("broken on purpose");
        }
      },
    });
  });
  await page.goto("/settings");
  await expect(
    page.getByRole("heading", { name: "Something went wrong" }),
  ).toBeVisible();
  await pressWindowButtons(page);
});

test("the page's scroll bar follows the mouse, below the window's buttons", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1360, height: 700 });
  await page.goto("/settings");
  const bar = page.locator(".page-scrollbar");
  const thumb = bar.locator("div");
  await expect(thumb).toBeVisible();
  const track = (await bar.boundingBox())!;
  expect(track.y).toBe(32);
  expect(track.x + track.width).toBe(1360);
  const scrolled = () => page.evaluate(() => Math.round(window.scrollY));

  // Drag it to the end, from its outer edge: the last pixel of the window counts too.
  const start = (await thumb.boundingBox())!;
  await page.mouse.move(1359, start.y + 10);
  await page.mouse.down();
  await page.mouse.move(1359, start.y + 60, { steps: 4 });
  const halfway = await scrolled();
  expect(halfway).toBeGreaterThan(0);
  await page.mouse.move(1200, 699, { steps: 4 });
  await page.mouse.up();
  const end = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight,
  );
  expect(await scrolled()).toBeCloseTo(end, -1);
  // Letting go lets go.
  await page.mouse.move(1200, 200);
  expect(await scrolled()).toBeCloseTo(end, -1);

  // A click beside it moves a page that way.
  await page.mouse.click(1355, 40);
  await expect.poll(scrolled).toBeLessThan(end - 300);
});

test("a browser gets no window buttons and its own page scroll bar", async ({
  browser,
}) => {
  const page = await browser.newPage();
  await page.goto("/settings");
  await expect(page.locator("[data-window-controls]")).toBeHidden();
  await expect(page.locator(".page-scrollbar")).toHaveCount(0);
  await page.close();
});
