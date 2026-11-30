import type { Page } from "@playwright/test";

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
