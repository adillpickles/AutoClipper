import type { Locator, Page } from "@playwright/test";

export function libraryPage(page: Page) {
  const main = page.getByRole("main");
  const channels = main.getByRole("list", { name: /^channels$/i });
  return {
    emptyState: main.getByText(/no analyses yet/i),
    analyzeVod: main.getByRole("link", { name: /analyze a vod/i }),
    trackChannel: main.getByRole("link", { name: /track a channel/i }),
    search: main.getByRole("searchbox", { name: /search/i }),
    /** The gallery tiles or All rows. */
    jobs: main.getByRole("list", { name: /^analyses$/i }),
    /** By channel: one section per channel, each with a heading and a row of tiles. */
    channels,
    /** A channel section's heading (its name links to the channel's page). */
    channelHeading: (name: RegExp) => channels.getByRole("heading", { name }),
    /** A channel section's "Show all", which narrows the library to that channel. */
    showAll: (name: RegExp) =>
      main.getByRole("button", {
        name: new RegExp(`^show all .* of ${name.source}`, "i"),
      }),
    /** A job's tile or row by its VOD ID. */
    job: (videoId: string) =>
      main.getByTestId(`library-job-${videoId}`).first(),
    /** A job's tile or row by the job's page it opens. */
    jobById: (jobId: string) =>
      main.locator(`a[href="/jobs/${jobId}/results"]`),
    /** The link that opens a tile or row (its title). */
    open: (job: Locator) => job.getByRole("link").first(),
    /** A tile's or row's channel name, a link to the channel's page. */
    channelLink: (job: Locator, name: RegExp) =>
      job.getByRole("link", { name }),
    /** A tile's or row's trash button (it shows on hover and focus). */
    deleteButton: (job: Locator) =>
      job.getByRole("button", { name: /^delete /i }),
    /** The ⋯ button of a tile or row (it shows on hover and focus). */
    moreActions: (job: Locator) =>
      job.getByRole("button", { name: /more actions/i }),
    menuItem: (name: RegExp) => page.getByRole("menuitem", { name }),
    details: page.getByRole("dialog"),
    /** The delete or Clear all confirmation. */
    confirmDialog: page.getByRole("dialog", { name: /^(delete|clear all)/i }),
    confirm: (name: RegExp) =>
      page.getByRole("dialog").getByRole("button", { name }),
    /** By channel / All / Gallery. */
    view: (name: RegExp) =>
      main
        .getByRole("radiogroup", { name: /^view$/i })
        .getByRole("radio", { name }),
    status: (name: RegExp) =>
      main
        .getByRole("radiogroup", { name: /filter by status/i })
        .getByRole("radio", { name }),
    /** The toolbar's select-mode toggle. */
    select: main.getByRole("button", { name: /^select$/i }),
    /** Select mode's floating bar: the count, Select all, Delete or Clear all. */
    selectionBar: page.getByRole("region", { name: /selected analyses/i }),
    selectCheckbox: (name: RegExp) => main.getByRole("checkbox", { name }),
    removeChannel: main.getByRole("button", { name: /remove filter/i }),
    noMatches: main.getByText(/no matching analyses/i),
  };
}
