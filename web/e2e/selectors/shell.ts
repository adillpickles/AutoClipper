import type { Page } from "@playwright/test";

/** The app shell's sidebar (a 56px icon rail by default; links keep their names). */
export function appNav(page: Page) {
  const nav = page.getByRole("navigation", { name: /^primary$/i });
  return {
    nav,
    home: nav.getByRole("link", { name: /^home$/i }),
    library: nav.getByRole("link", { name: /^library$/i }),
    expand: nav.getByRole("button", { name: /expand sidebar/i }),
    collapse: nav.getByRole("button", { name: /collapse sidebar/i }),
  };
}

/** Parts of the shell every page has. */
export function shell(page: Page) {
  return {
    skipLink: page.getByRole("link", { name: /skip to main content/i }),
    /** Every element with the skip link's target id, hidden kept pages included. */
    mainContentIds: page.locator('[id="main-content"]'),
    /**
     * The top bar's mock-data status (a chip, or a dot on a phone's focus page), in the shown
     * page's top bar: a kept page's shell has one too, hidden.
     */
    mockData: page.getByRole("banner").getByTestId("mock-data-status"),
    mockDataChip: page.getByRole("banner").getByTestId("mock-data-chip"),
    toasts: page.getByTestId("toasts"),
  };
}
