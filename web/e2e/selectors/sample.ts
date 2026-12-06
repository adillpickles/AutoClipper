import type { Page } from "@playwright/test";

/** Sample mode's own pieces (#347): the top bar's tour button, the tour's card and the app note. */
export function samplePage(page: Page) {
  const tour = page.getByRole("dialog", { name: /^tour$/i });
  const note = page.getByTestId("sample-note");
  return {
    takeTour: page
      .getByRole("banner")
      .getByRole("button", { name: /^take the tour$/i }),
    tour,
    /** The tour's card while it shows step `id` (`WalkthroughStep.id`). */
    tourStep: (id: string) =>
      page.locator(`[data-walkthrough-card][data-walkthrough-step="${id}"]`),
    /** What an action step asks for while Next is off ("Press play to continue"). */
    tourHint: tour.locator("[data-walkthrough-hint]"),
    tourSpotlight: page.locator("[data-walkthrough-spotlight]"),
    tourNext: tour.getByRole("button", { name: /^next$/i }),
    tourBack: tour.getByRole("button", { name: /^back$/i }),
    tourDone: tour.getByRole("button", { name: /^done$/i }),
    tourDownload: tour.getByRole("link", { name: /download autoclipper/i }),
    tourSkip: tour.getByRole("button", { name: /skip the tour/i }),
    note,
    noteTitle: note.getByRole("heading"),
    noteDownload: note.getByRole("link", { name: /download autoclipper/i }),
    keepExploring: note.getByRole("button", { name: /keep exploring/i }),
  };
}
