import type { Locator, Page } from "@playwright/test";

// Every selector the e2e specs use, in one place, so a UI redesign only needs edits here.
// They go by role and accessible name (what a screen reader announces), not CSS classes or
// layout. Names are case-insensitive patterns so small copy changes still match.

/** A job's results, which also show its progress while it runs (`/jobs/<id>` redirects here). */
export const RESULTS_URL = /\/jobs\/[^/]+\/results$/;
export const EDITOR_URL = /\/jobs\/[^/]+\/results\/[^/]+$/;
/** The setup page between the start page and the analysis. */
export const SETUP_URL = /\/new\?/;
/** The library with the job just created outlined. */
export const LIBRARY_HIGHLIGHT_URL = /\/library\?highlight=[^&]+/;

export function startPage(page: Page) {
  return {
    vodInput: page.getByLabel(/twitch vod link/i),
    submit: page.getByRole("button", { name: /^continue$/i }),
    /** The `+` menu: upload a file or use a path. */
    addFile: page.getByRole("button", { name: /add a video file/i }),
    presets: page.getByRole("radiogroup", { name: /preset/i }),
    recent: page.getByRole("list", { name: /recent analyses/i }),
    /** "Pick from <login>'s VODs in Channels", under a channel link pasted by mistake. */
    channelLink: page.getByRole("link", { name: /^pick from .+ vods/i }),
  };
}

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
    /** The clip's rank and title, in the focus page's top bar. */
    title: page.getByRole("banner").getByRole("heading", { level: 1 }),
    /** The 9:16 preview; `data-layout` names the layout it shows. */
    canvas: page.getByTestId("editor-canvas"),
    /** "Layout: Split facecam ▾" above the canvas, and the menu it opens. */
    layout: page.getByRole("button", { name: /^layout:/i }),
    layoutOption: (name: RegExp) =>
      page.getByRole("menu", { name: /^layout$/i }).getByRole("menuitemradio", {
        name,
      }),
    crop: page.getByRole("button", { name: /^crop$/i }),
    /** Crop mode's source frame and its boxes. */
    cropFrame: page.getByTestId("crop-frame"),
    cropBoxes: page.getByTestId("crop-frame").getByRole("group"),
    cropBox: (name: RegExp) =>
      page.getByTestId("crop-frame").getByRole("group", { name }),
    /** A box's corner handle ("main" or "facecam"; "nw", "ne", "sw" or "se"). */
    cropHandle: (box: "main" | "facecam", corner: "nw" | "ne" | "sw" | "se") =>
      page
        .getByTestId("crop-frame")
        .locator(`[data-crop-handles="${box}"] [data-corner="${corner}"]`),
    exportButton: page.getByRole("button", { name: /^export$/i }),
    /** The finished export's download, in the top bar. */
    download: page.getByRole("link", { name: /^download clip$/i }),
    reset: page.getByRole("button", { name: /^reset$/i }),
    /** The timeline under the canvas, its filmstrip (`data-status`) and the trim handles. */
    timeline: page.getByTestId("editor-timeline"),
    filmstrip: page.getByTestId("timeline-filmstrip"),
    /** The timeline's sideways-scrolling lanes. */
    timelineScroller: page.getByTestId("timeline-scroller"),
    trimStart: page.getByRole("slider", { name: /^clip start$/i }),
    trimEnd: page.getByRole("slider", { name: /^clip end$/i }),
    /** In the timeline's toolbar, beside "Set end to playhead". */
    setStartToPlayhead: page.getByRole("button", {
      name: /set start to playhead/i,
    }),
    /** The right tool strip (a bar along the bottom on a phone), its tools and their panels. */
    toolStrip: page.getByRole("group", { name: /editor tools/i }),
    tool: (name: RegExp) =>
      page
        .getByRole("group", { name: /editor tools/i })
        .getByRole("button", { name }),
    toolPanel: (name: RegExp) => page.getByRole("region", { name }),
    backToClips: page.getByRole("link", {
      name: /back to (the )?(clips|results)/i,
    }),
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

/** The Channels page: the tracked channels bar, the VOD tiles and select mode. */
export function channelsPage(page: Page) {
  const main = page.getByRole("main");
  const bar = page.getByRole("navigation", { name: /tracked channels/i });
  const selection = page.getByRole("region", { name: /selected vods/i });
  return {
    /** The "Channel name or link" field (centered on an empty page, or in the "+" popover). */
    channelInput: page.getByLabel(/channel name or link/i),
    track: page.getByRole("button", { name: /^track$/i }),
    bar,
    channel: (name: string | RegExp) => bar.getByRole("link", { name }),
    all: bar.getByRole("link", { name: /^all$/i }),
    /** A channel's ✕ (shown on hover or focus). */
    untrack: (name: RegExp) =>
      bar.getByRole("button", {
        name: new RegExp(`^untrack ${name.source}`, name.flags),
      }),
    addChannel: bar.getByRole("button", { name: /track a channel/i }),
    tiles: main.getByRole("article"),
    selectToggle: main.getByRole("button", { name: /^(select|cancel)$/i }),
    checkboxes: main.getByRole("checkbox", { name: /^select /i }),
    selection,
    analyze: selection.getByRole("button", { name: /^analyze$/i }),
  };
}

/** Parse the clip count out of "Top N · M ready" on the results screen. */
export async function readMomentCount(page: Page): Promise<number> {
  const text = (await resultsPage(page).count.textContent()) ?? "";
  const match = /top (\d+)/i.exec(text);
  if (!match) throw new Error(`No moment count in ${JSON.stringify(text)}`);
  return Number(match[1]);
}

/** The settings page (#270): the profiles and the output folder. */
export function settingsPage(page: Page) {
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startsWith = (name: string) => new RegExp(`^${escaped(name)}`);
  return {
    profiles: page.getByRole("list", { name: /^profiles$/i }),
    /** A profile's row (its select button's name starts with the profile's name). */
    row: (name: string) =>
      page
        .getByTestId("profile-row")
        .filter({ has: page.getByRole("button", { name: startsWith(name) }) }),
    rows: page.getByTestId("profile-row"),
    /** The ⋯ menu button on a profile's row ("Clips" doesn't match "Clips + highlights"). */
    actions: (name: string) =>
      page.getByRole("button", {
        name: `More actions for ${name}`,
        exact: true,
      }),
    newProfile: page.getByRole("button", { name: /^new profile$/i }),
    nameField: page.getByRole("textbox", { name: /^profile name$/i }),
    editor: page.getByTestId("profile-editor"),
    saved: page.getByRole("status").filter({ hasText: /^saved$/i }),
    folder: page.getByRole("textbox", { name: /^output folder$/i }),
  };
}
