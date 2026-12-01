import type { Locator, Page } from "@playwright/test";

/** The results page's Timeline view: the VOD player, the scrub track and the moment list. */
export function timelineView(page: Page) {
  const main = page.getByRole("main");
  const bar = page.getByTestId("player-bar");
  const list = page.getByTestId("moment-list");
  return {
    /** The results toolbar's Timeline view switch. */
    show: main
      .getByRole("radio", { name: /^timeline$/i })
      .or(main.getByRole("button", { name: /^timeline$/i }))
      .first(),
    /** The results toolbar's Grid view switch (to leave the timeline and come back). */
    showGrid: main
      .getByRole("radio", { name: /^grid$/i })
      .or(main.getByRole("button", { name: /^grid$/i }))
      .first(),
    /** The 16:9 frame; `data-mode` is what plays: `twitch`, `file`, `none` or `pending`. */
    player: page.getByTestId("vod-player"),
    playerVideo: page.getByTestId("vod-player-video"),
    /** The line under the player saying why the full VOD isn't playing. */
    playerNote: page.getByTestId("vod-player-note"),
    play: bar.getByRole("button", { name: /^(play|pause)$/i }),
    nextMoment: bar.getByRole("button", { name: /^next moment$/i }),
    previousMoment: bar.getByRole("button", { name: /^previous moment$/i }),
    time: page.getByTestId("player-time"),
    /** The moment under the playhead, named under the player with its Open clip button. */
    currentMoment: page.getByTestId("current-moment"),
    openCurrentClip: page
      .getByTestId("current-moment")
      .getByRole("button", { name: /^open clip \d+$/i }),
    /** The scrub track, a slider whose value is the player's time. */
    track: page.getByRole("slider", { name: /^playhead$/i }),
    playhead: page.getByTestId("playhead"),
    /** A top moment's span on the track (`data-span-left-pct`, `data-snapped`). */
    topSpans: page.locator("[data-span-id][data-span-left-pct]"),
    span: (id: string): Locator => page.locator(`[data-span-id="${id}"]`),
    list,
    playMoment: (rank: number) =>
      list.getByRole("button", {
        name: new RegExp(`^play moment ${rank} from`, "i"),
      }),
    openClip: (rank: number) =>
      list.getByRole("button", {
        name: new RegExp(`^open clip ${rank}$`, "i"),
      }),
  };
}
