// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  loadTwitchEmbed,
  resetTwitchEmbedForTests,
  TWITCH_EMBED_SRC,
  twitchTime,
} from "./twitch-embed";

// These tests never let the script load: they fire its load and error events by hand.

type TwitchWindow = Window & { Twitch?: { Player?: unknown } };

function injected(): HTMLScriptElement[] {
  return [
    ...document.querySelectorAll<HTMLScriptElement>(
      "script[data-twitch-embed]",
    ),
  ];
}

describe("loadTwitchEmbed", () => {
  beforeEach(() => {
    resetTwitchEmbedForTests();
    delete (window as TwitchWindow).Twitch;
    for (const script of injected()) script.remove();
  });

  afterEach(() => {
    delete (window as TwitchWindow).Twitch;
    for (const script of injected()) script.remove();
  });

  it("adds Twitch's script once and resolves with its player", async () => {
    const first = loadTwitchEmbed();
    const second = loadTwitchEmbed();
    const scripts = injected();
    expect(scripts).toHaveLength(1);
    expect(scripts[0].getAttribute("src")).toBe(TWITCH_EMBED_SRC);
    expect(scripts[0].async).toBe(true);

    const Player = class {};
    (window as TwitchWindow).Twitch = { Player };
    scripts[0].dispatchEvent(new Event("load"));
    await expect(first).resolves.toBe(Player);
    await expect(second).resolves.toBe(Player);
    // Already loaded: no other script.
    await expect(loadTwitchEmbed()).resolves.toBe(Player);
    expect(injected()).toHaveLength(1);
  });

  it("rejects when the script can't load, and tries again on the next call", async () => {
    const failed = loadTwitchEmbed();
    injected()[0].dispatchEvent(new Event("error"));
    await expect(failed).rejects.toThrow("didn't load");
    expect(injected()).toHaveLength(0);

    void loadTwitchEmbed().catch(() => undefined);
    expect(injected()).toHaveLength(1);
  });

  it("rejects a script that loads without a player, and removes it before trying again", async () => {
    const loading = loadTwitchEmbed();
    injected()[0].dispatchEvent(new Event("load"));
    await expect(loading).rejects.toThrow("without a player");
    expect(injected()).toHaveLength(0);

    void loadTwitchEmbed().catch(() => undefined);
    expect(injected()).toHaveLength(1);
  });
});

describe("twitchTime", () => {
  it("writes a start time the way Twitch's player reads it", () => {
    expect(twitchTime(0)).toBe("0h0m0s");
    expect(twitchTime(118.9)).toBe("0h1m58s");
    expect(twitchTime(3723)).toBe("1h2m3s");
    expect(twitchTime(-5)).toBe("0h0m0s");
    expect(twitchTime(Number.NaN)).toBe("0h0m0s");
  });
});
