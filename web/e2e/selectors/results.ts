import type { Page } from "@playwright/test";

export function resultsPage(page: Page) {
  return {
    /** "Top N · M ready" in the toolbar, once the analysis is done. */
    count: page.getByTestId("results-count"),
    /** One "Edit clip N" link per clip tile. */
    editLinks: page.getByRole("link", { name: /^edit clip \d+/i }),
    editClip: (rank: number) =>
      page.getByRole("link", {
        name: new RegExp(`^edit clip ${rank}\\b`, "i"),
      }),
    openHighlights: page
      .getByRole("main")
      .getByRole("button", { name: /^highlights video$/i }),
    /** A tile's cover and title open the clip pop-up ("Clip N: title"). */
    openClip: (rank: number) =>
      page
        .getByRole("main")
        .getByRole("button", { name: new RegExp(`^clip ${rank}:`, "i") }),
    clipDialog: page.getByRole("dialog"),
    /** The pop-up's round Download, Share and Edit buttons. */
    clipActions: page
      .getByRole("dialog")
      .getByRole("group", { name: /^clip actions$/i }),
    /** The finished results' one heading: the VOD's title. */
    vodTitle: page.getByRole("main").getByRole("heading", { level: 1 }),
    /** Re-analyze, a button in the page's header (it asks to confirm). */
    reanalyze: page
      .getByRole("main")
      .getByRole("button", { name: /^re-analyze$/i }),
    /** The top bar's way back to the Library. */
    backToLibrary: page
      .getByRole("banner")
      .getByRole("link", { name: /^library$/i }),
    /** Grid, List or Timeline in the toolbar. */
    view: (name: RegExp) => page.getByRole("radio", { name }),
  };
}

/** Parse the clip count out of "Top N · M ready" on the results screen. */
export async function readMomentCount(page: Page): Promise<number> {
  const text = (await resultsPage(page).count.textContent()) ?? "";
  const match = /top (\d+)/i.exec(text);
  if (!match) throw new Error(`No moment count in ${JSON.stringify(text)}`);
  return Number(match[1]);
}
