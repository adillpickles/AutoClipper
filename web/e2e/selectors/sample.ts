import type { Page } from "@playwright/test";

/** Sample mode's own pieces (#347): the tour's card, Settings' Restart the tour and the app note. */
export function samplePage(page: Page) {
  const tour = page.getByRole("dialog", { name: /^tour$/i });
  const note = page.getByTestId("sample-note");
  return {
    /** Settings → Help → "Restart the tour". */
    restartTour: page
      .getByRole("main")
      .getByRole("button", { name: /^restart the tour/i }),
    tour,
    /** The tour's card while it shows step `id` (`WalkthroughStep.id`). */
    tourStep: (id: string) =>
      page.locator(`[data-walkthrough-card][data-walkthrough-step="${id}"]`),
    /** What an action step asks for while Next is off ("Press play to continue"). */
    tourHint: tour.locator("[data-walkthrough-hint]"),
    tourSpotlight: page.locator("[data-walkthrough-spotlight]"),
    /** The card's pause fill, shown after an action while the current step stays up. */
    tourPause: tour.locator("[data-walkthrough-pause]"),
    tourNext: tour.getByRole("button", { name: /^next$/i }),
    tourBack: tour.getByRole("button", { name: /^back$/i }),
    /** The end card's way back to the sample's home. */
    tourExplore: tour.getByRole("button", { name: /^explore the sample$/i }),
    tourDownload: tour.getByRole("link", { name: /^download the app$/i }),
    tourSkip: tour.getByRole("button", { name: /skip the tour/i }),
    /** The card that asks a first visitor whether they'd like the tour. */
    welcome: page.getByRole("dialog", { name: /quick tour/i }),
    welcomeTake: page
      .getByRole("dialog", { name: /quick tour/i })
      .getByRole("button", { name: /^take the tour$/i }),
    welcomeLater: page
      .getByRole("dialog", { name: /quick tour/i })
      .getByRole("button", { name: /^maybe later$/i }),
    /** The slim bar a visitor who said "Maybe later" keeps until they take the tour or close it. */
    banner: page.getByTestId("sample-tour-banner"),
    bannerTake: page
      .getByTestId("sample-tour-banner")
      .getByRole("button", { name: /^take the tour$/i }),
    bannerClose: page
      .getByTestId("sample-tour-banner")
      .getByRole("button", { name: /^dismiss$/i }),
    note,
    noteTitle: note.getByRole("heading"),
    noteDownload: note.getByRole("link", { name: /download autoclipper/i }),
    keepExploring: note.getByRole("button", { name: /keep exploring/i }),
  };
}
