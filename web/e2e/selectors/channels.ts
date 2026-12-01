import type { Page } from "@playwright/test";

/**
 * The Channels page: the tracked channels bar, each channel's header (auto-process switch,
 * "Process all"), the VOD tiles and select mode.
 */
export function channelsPage(page: Page) {
  const main = page.getByRole("main");
  const bar = page.getByRole("navigation", { name: /tracked channels/i });
  const selection = page.getByRole("region", { name: /selected vods/i });
  const processAllDialog = page.getByRole("dialog", { name: /process all/i });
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
    /** The round button over a tile that processes it now (shown on hover or focus). */
    processButtons: main.getByRole("button", { name: /^process (?!all)/i }),
    /** "Process all" in a channel's header, and the confirmation it opens. */
    processAll: main.getByRole("button", { name: /^process all/i }),
    processAllDialog,
    confirmProcessAll: processAllDialog.getByRole("button", {
      name: /^process \d+$/i,
    }),
    autoSwitch: main.getByRole("switch", { name: /auto-process new vods/i }),
    /** The icon button that turns select mode on ("Select") and off ("Cancel"). */
    selectToggle: main.getByRole("button", { name: /^(select|cancel)$/i }),
    checkboxes: main.getByRole("checkbox", { name: /^select /i }),
    selection,
    analyze: selection.getByRole("button", { name: /^analyze$/i }),
  };
}
