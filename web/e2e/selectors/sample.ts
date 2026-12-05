import type { Page } from "@playwright/test";

/** Sample mode's own pieces (#347): the banner, the guided tour's card and the app note. */
export function samplePage(page: Page) {
  const banner = page.getByRole("region", { name: /^sample mode$/i });
  const tour = page.getByRole("dialog", { name: /^tour$/i });
  const note = page.getByTestId("sample-note");
  return {
    banner,
    bannerDownload: banner.getByRole("link", { name: /download autoclipper/i }),
    takeTour: banner.getByRole("button", { name: /take the tour/i }),
    tour,
    /** The tour's card while it shows step `id` (`WalkthroughStep.id`). */
    tourStep: (id: string) =>
      page.locator(`[data-walkthrough-card][data-walkthrough-step="${id}"]`),
    tourNext: tour.getByRole("button", { name: /^next$/i }),
    tourDone: tour.getByRole("button", { name: /^done$/i }),
    tourSkip: tour.getByRole("button", { name: /skip the tour/i }),
    note,
    noteTitle: note.getByRole("heading"),
    noteDownload: note.getByRole("link", { name: /download autoclipper/i }),
    keepExploring: note.getByRole("button", { name: /keep exploring/i }),
  };
}
