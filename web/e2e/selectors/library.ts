import type { Locator, Page } from "@playwright/test";

export function libraryPage(page: Page) {
  const main = page.getByRole("main");
  return {
    emptyState: main.getByText(/no analyses yet/i),
    analyzeVod: main.getByRole("link", { name: /analyze a vod/i }),
    search: main.getByRole("searchbox", { name: /search/i }),
    /** The gallery tiles or All rows. */
    jobs: main.getByRole("list", { name: /^analyses$/i }),
    channels: main.getByRole("list", { name: /^channels$/i }),
    /** A job's tile or row by its VOD ID. */
    job: (videoId: string) =>
      main.getByTestId(`library-job-${videoId}`).first(),
    /** The link that opens a tile or row (its title). */
    open: (job: Locator) => job.getByRole("link").first(),
    /** The ⋯ button of a tile or row (it shows on hover and focus). */
    moreActions: (job: Locator) =>
      job.getByRole("button", { name: /more actions/i }),
    menuItem: (name: RegExp) => page.getByRole("menuitem", { name }),
    details: page.getByRole("dialog"),
    /** By channel / All / Gallery. */
    view: (name: RegExp) =>
      main
        .getByRole("radiogroup", { name: /^view$/i })
        .getByRole("radio", { name }),
    status: (name: RegExp) =>
      main
        .getByRole("radiogroup", { name: /filter by status/i })
        .getByRole("radio", { name }),
    removeChannel: main.getByRole("button", { name: /remove filter/i }),
    noMatches: main.getByText(/no matching analyses/i),
  };
}
