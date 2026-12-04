import type { Page } from "@playwright/test";

export function setupPage(page: Page) {
  const customise = page.getByRole("region", { name: /^customise$/i });
  return {
    /** The VOD's title beside its cover. */
    title: page.getByRole("heading", { level: 1 }),
    rangeStart: page.getByRole("slider", { name: /range start/i }),
    rangeEnd: page.getByRole("slider", { name: /range end/i }),
    /** The range's times as fields under the strip (Enter on a handle focuses its field). */
    rangeStartField: page.getByLabel(/^start time$/i),
    rangeEndField: page.getByLabel(/^end time$/i),
    /** "Analyzed before", with Open previous results and Re-analyze. */
    analyzedBefore: page.getByTestId("analyzed-before"),
    reanalyze: page.getByRole("button", { name: /^re-analyze$/i }),
    /** The folded options: its toggle (named "Customise" and their summary) and its region. */
    customiseToggle: page.getByRole("button", { name: /^customise/i }),
    customise,
    make: customise.getByRole("radiogroup", { name: /^make$/i }),
    layouts: customise.getByRole("radiogroup", { name: /^layout$/i }),
    captionStyles: customise.getByRole("radiogroup", {
      name: /caption style/i,
    }),
    /**
     * "Find moments": beside the cover on a desktop, in the bottom bar on a phone. The other one
     * is `display: none`, so the role query only finds the one shown.
     */
    findMoments: page.getByRole("button", { name: /^find moments$/i }),
    mobileBar: page.getByTestId("mobile-submit-bar"),
  };
}
