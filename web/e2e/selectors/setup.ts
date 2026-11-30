import type { Page } from "@playwright/test";

export function setupPage(page: Page) {
  return {
    title: page.getByRole("heading", { level: 1 }),
    rangeStart: page.getByRole("slider", { name: /range start/i }),
    rangeEnd: page.getByRole("slider", { name: /range end/i }),
    layout: page.getByRole("button", { name: /^layout:/i }),
    layoutPicker: page.getByRole("dialog", { name: /^layout$/i }),
    captionStyles: page.getByRole("radiogroup", { name: /caption style/i }),
    /**
     * "Find moments": the summary's on a desktop, the bottom bar's on a phone. The other one is
     * `display: none`, so the role query only finds the one shown.
     */
    findMoments: page.getByRole("button", { name: /^find moments$/i }),
    mobileBar: page.getByTestId("mobile-submit-bar"),
  };
}
