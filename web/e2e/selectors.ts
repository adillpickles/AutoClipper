import type { Page } from "@playwright/test";

// Every selector the e2e specs use, in one place, so a UI redesign only needs edits here.
// They go by role and accessible name (what a screen reader announces), not CSS classes or
// layout. Names are case-insensitive patterns so small copy changes still match.

/** The demo VOD from the README and `scripts/demo.*`. */
export const DEMO_VOD_URL = "https://www.twitch.tv/videos/2941757172";
export const DEMO_VOD_ID = "2941757172";

export const JOB_URL = /\/jobs\/[^/]+$/;
export const RESULTS_URL = /\/jobs\/[^/]+\/results$/;
export const EDITOR_URL = /\/jobs\/[^/]+\/results\/[^/]+$/;

export function startPage(page: Page) {
  return {
    vodInput: page.getByLabel(/twitch vod link/i),
    submit: page.getByRole("button", { name: /find the best moments/i }),
  };
}

export function resultsPage(page: Page) {
  return {
    /** "Top N moments" above the clip cards. */
    momentsHeading: page.getByRole("heading", {
      level: 2,
      name: /top \d+ moments?/i,
    }),
    /** One "Edit clip N" link per clip card. */
    editLinks: page.getByRole("link", { name: /^edit clip \d+/i }),
    editClip: (rank: number) =>
      page.getByRole("link", {
        name: new RegExp(`^edit clip ${rank}\\b`, "i"),
      }),
    openHighlights: page
      .getByRole("main")
      .getByRole("button", { name: /make highlights video/i }),
  };
}

export function highlightsDialog(page: Page) {
  const dialog = page.getByRole("dialog", { name: /highlights/i });
  return {
    dialog,
    momentCheckboxes: dialog.getByRole("checkbox", { name: /include moment/i }),
    close: dialog.getByRole("button", { name: /^close$/i }),
  };
}

export function editorPage(page: Page) {
  return {
    title: page.getByRole("main").getByRole("heading", { level: 1 }),
    startInput: page.getByRole("spinbutton", { name: /^start/i }),
    endInput: page.getByRole("spinbutton", { name: /^end/i }),
    backToClips: page.getByRole("link", { name: /back to (the )?clips/i }),
  };
}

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

export function libraryPage(page: Page) {
  return {
    heading: page.getByRole("main").getByRole("heading", { level: 1 }),
    search: page.getByRole("searchbox", { name: /search/i }),
    jobs: page.getByRole("list", { name: /analysis jobs/i }),
  };
}

/** Parse the moment count out of "Top N moments" on the results screen. */
export async function readMomentCount(page: Page): Promise<number> {
  const text = (await resultsPage(page).momentsHeading.textContent()) ?? "";
  const match = /top (\d+) moments?/i.exec(text);
  if (!match) throw new Error(`No moment count in ${JSON.stringify(text)}`);
  return Number(match[1]);
}
