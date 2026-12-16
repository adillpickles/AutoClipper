import type { Page } from "@playwright/test";

export function startPage(page: Page) {
  return {
    /** The one box for any Twitch link: a VOD continues to setup, a channel is tracked. */
    vodInput: page.getByLabel(/stream, video or channel link/i),
    /** The box's round submit: "Continue" for a VOD, "Track channel" for a channel. */
    submit: page.getByRole("button", { name: /^(continue|track channel)$/i }),
    /** The `+` menu: upload a file or use a path. */
    addFile: page.getByRole("button", { name: /add a video file/i }),
    /** What to make: one option per profile (Clips, Clips + highlights, Highlights, …). */
    presets: page.getByRole("radiogroup", { name: /preset/i }),
    recent: page.getByRole("list", { name: /recent analyses/i }),
  };
}
