import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test, type Page } from "@playwright/test";

// The page AutoClipper's window shows while the first launch downloads (packaging/setup.html). It
// needs no server. Every button gets a real mouse click, which fails when something lies over it.

const SETUP_PAGE = pathToFileURL(resolve("../packaging/setup.html")).href;

const SIZES = [
  { width: 1360, height: 860 },
  { width: 744, height: 481 },
  { width: 375, height: 700 },
];

const PROGRESS = {
  event: "progress",
  heading: "Getting things ready",
  status: "Downloading AutoClipper: 24 of 271 MB",
  percent: 9,
};
const ERROR = {
  event: "error",
  heading: "Couldn't set up AutoClipper",
  message:
    "The download didn't finish. Check your internet connection, then try again. What's here already is kept.",
  details: true,
  logs: true,
};

async function open(page: Page, inWindow = false) {
  await page.addInitScript((marked) => {
    const words: string[] = [];
    Object.assign(window, {
      words,
      chrome: {
        webview: {
          postMessage: (word: string) => words.push(word),
          addEventListener: () => {},
        },
      },
    });
    if (!marked) return;
    // As AutoClipper's window marks it, before the page is there.
    new MutationObserver((_, observer) => {
      if (!document.documentElement) return;
      document.documentElement.setAttribute("data-window", "windows");
      observer.disconnect();
    }).observe(document, { childList: true });
  }, inWindow);
  await page.goto(SETUP_PAGE);
}

const show = (page: Page, event: object) =>
  page.evaluate(
    (it) => (window as unknown as { show(event: object): void }).show(it),
    event,
  );

const words = (page: Page) =>
  page.evaluate(() => (window as unknown as { words: string[] }).words);

for (const size of SIZES) {
  test.describe(`at ${size.width}x${size.height}`, () => {
    test.use({ viewport: size });

    test("Skip intro takes the mouse on every screen of the welcome", async ({
      page,
    }) => {
      for (const name of ["", "hi", "welcome", "goes-in", "light-up"]) {
        await open(page);
        await show(page, { ...PROGRESS, intro: true });
        if (name) {
          await expect(page.locator("body")).toHaveAttribute(
            "data-scene",
            name,
            { timeout: 15_000 },
          );
        }
        await page.getByRole("button", { name: "Skip intro" }).click();
        expect(await words(page)).toEqual(["skip"]);
        await expect(
          page.getByRole("heading", { name: "Getting things ready" }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Skip intro" }),
        ).toBeHidden();
      }
    });

    test("the window's own buttons take the mouse on every screen", async ({
      page,
    }) => {
      const press = async () => {
        await page.evaluate(() => {
          (window as unknown as { words: string[] }).words.length = 0;
        });
        for (const name of ["Minimize", "Maximize", "Close"]) {
          await page
            .locator("[data-window-controls]")
            .getByRole("button", { name })
            .click();
        }
        expect(await words(page)).toEqual(["minimize", "maximize", "close"]);
      };
      await open(page, true);
      await press();
      await show(page, { ...PROGRESS, intro: true });
      for (const name of ["hi", "welcome", "goes-in", "light-up", "wait"]) {
        await expect(page.locator("body")).toHaveAttribute("data-scene", name, {
          timeout: 15_000,
        });
        await press();
      }
      await show(page, { ...ERROR, action: "retry" });
      await press();
      await page.getByRole("button", { name: "Try again" }).click();
      expect((await words(page)).at(-1)).toBe("retry");

      // Skip intro sits below them, not under them.
      await open(page, true);
      await show(page, { ...PROGRESS, intro: true });
      await page.getByRole("button", { name: "Skip intro" }).click();
      expect(await words(page)).toEqual(["skip"]);
    });

    test("an error's and a question's buttons take the mouse", async ({
      page,
    }) => {
      const press = async (event: object, buttons: [string, string][]) => {
        for (const [name, word] of buttons) {
          await open(page);
          await show(page, { ...PROGRESS, intro: true });
          await show(page, event);
          await page.getByRole("button", { name, exact: true }).click();
          expect(await words(page)).toEqual(["seen", word]);
        }
      };
      await press({ ...ERROR, action: "retry" }, [
        ["Try again", "retry"],
        ["Close", "close"],
        ["Copy details", "copy"],
        ["Open logs", "logs"],
      ]);
      await open(page);
      await show(page, { ...ERROR, action: "retry" });
      await page.getByRole("button", { name: "Try again" }).dblclick();
      expect(await words(page)).toEqual(["retry"]);
      await press({ ...ERROR, action: "repair" }, [["Repair", "repair"]]);
      await press(
        {
          event: "question",
          heading: "Captions didn't install",
          message: "AutoClipper works without them. Go on without captions?",
        },
        [
          ["Yes", "yes"],
          ["No", "no"],
        ],
      );
    });
  });
}
