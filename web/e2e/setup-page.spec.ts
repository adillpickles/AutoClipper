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

/** Until a scene plays for real: they're all rehearsed first, unseen. */
const scene = (page: Page, name: string) =>
  expect(page.locator("body:not(.rehearsal)")).toHaveAttribute(
    "data-scene",
    name,
    { timeout: 15_000 },
  );

/** The biggest difference of any pixel from the empty window's color. */
async function brightest(page: Page): Promise<number> {
  const picture = (await page.screenshot()).toString("base64");
  // Read on an empty page: the setup page's own rules allow no such picture.
  const reader = await page.context().newPage();
  const most = await reader.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    let most = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      most = Math.max(
        most,
        Math.abs(pixels[i]! - 0x0e),
        Math.abs(pixels[i + 1]! - 0x0e),
        Math.abs(pixels[i + 2]! - 0x10),
      );
    }
    return most;
  }, picture);
  await reader.close();
  return most;
}

test("the rehearsal of the scenes can't be seen, and Skip or an error ends it", async ({
  page,
}) => {
  await open(page);
  // Hold it on the brightest scene.
  await page.evaluate(() => {
    document.body.classList.add("rehearsal");
    document.body.dataset.scene = "come-out";
  });
  await page.waitForTimeout(300);
  expect(await brightest(page)).toBeLessThanOrEqual(1);
  await page.evaluate(() => document.body.classList.remove("rehearsal"));
  await page.waitForTimeout(300);
  expect(await brightest(page)).toBeGreaterThan(100);

  for (const end of ["skip", "error"]) {
    await open(page);
    await page.evaluate(
      ([progress, error, end]) => {
        const { show } = window as unknown as { show(event: object): void };
        show(progress);
        document.body.dataset.scene = "come-out"; // As far as it goes.
        void document.body.offsetWidth;
        if (end === "skip") document.getElementById("skip")!.click();
        else show(error);
      },
      [
        { ...PROGRESS, intro: true },
        { ...ERROR, action: "retry" },
        end,
      ] as const,
    );
    await expect(page.locator("body")).not.toHaveClass(/rehearsal|reset|intro/);
    // Nothing of the rehearsed scene fades out in sight.
    expect(
      await page
        .locator(".clip")
        .first()
        .evaluate((it) => getComputedStyle(it).opacity),
    ).toBe("0");
    await expect(page.locator("body")).toHaveAttribute(
      "data-scene",
      end === "skip" ? "wait" : "error",
    );
  }
});

test("Skip during the rehearsal still hands over when setup is already done", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(
    (progress) => {
      const { show } = window as unknown as { show(event: object): void };
      show(progress);
      show({ event: "ready" });
      document.getElementById("skip")!.click();
    },
    { ...PROGRESS, intro: true },
  );
  await expect.poll(() => words(page)).toEqual(["skip", "continue"]);
});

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
          await scene(page, name);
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
        await scene(page, name);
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
