import type { Page } from "@playwright/test";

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
