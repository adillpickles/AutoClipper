// The Twitch embedded player for the timeline's VOD player (#309). Twitch serves its player as a
// script (`embed/v1.js`) that puts an iframe in a given element and exposes seek, play, pause and
// the current time. It plays any public VOD at any time without downloading it.
//
// The script is third-party code, so it is loaded only on demand, only for a real analysis (never
// in mock mode or in tests, see `player-source.ts`), once per page, and a failed load (offline, a
// blocker) can be retried later. Twitch requires the page's host as `parent`; `localhost` and
// `127.0.0.1` both work over plain http.

/** Twitch's embed script. */
export const TWITCH_EMBED_SRC = "https://player.twitch.tv/js/embed/v1.js";

/**
 * How long the player may take to say it's ready before the timeline plays the server's video
 * instead. Twitch is usually ready within a couple of seconds; a VOD it won't open never is.
 */
export const TWITCH_READY_TIMEOUT_MS = 8_000;

/** The subset of Twitch's player options the timeline uses. */
export interface TwitchPlayerOptions {
  video: string;
  parent: string[];
  width: string | number;
  height: string | number;
  autoplay: boolean;
  muted?: boolean;
  /** Where to start, as `1h2m3s`. */
  time?: string;
}

/** The subset of a Twitch player the timeline uses. */
export interface TwitchPlayer {
  addEventListener(event: string, callback: (params?: unknown) => void): void;
  seek(timeS: number): void;
  play(): void;
  pause(): void;
  getCurrentTime(): number;
  isPaused(): boolean;
}

export interface TwitchPlayerClass {
  new (
    element: HTMLElement | string,
    options: TwitchPlayerOptions,
  ): TwitchPlayer;
  READY: string;
  PLAY: string;
  PLAYING: string;
  PAUSE: string;
  ENDED: string;
  SEEK: string;
}

type TwitchWindow = Window & { Twitch?: { Player?: TwitchPlayerClass } };

let loading: Promise<TwitchPlayerClass> | null = null;

/**
 * Load the embed script once and resolve with `Twitch.Player`. Rejects when the script can't load
 * (offline, blocked) or doesn't define the player; the next call then tries again.
 */
export function loadTwitchEmbed(): Promise<TwitchPlayerClass> {
  const win = window as TwitchWindow;
  if (win.Twitch?.Player) return Promise.resolve(win.Twitch.Player);
  if (loading) return loading;
  loading = new Promise<TwitchPlayerClass>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = TWITCH_EMBED_SRC;
    script.async = true;
    script.dataset.twitchEmbed = "true";
    script.onload = () => {
      const player = (window as TwitchWindow).Twitch?.Player;
      if (player) {
        resolve(player);
        return;
      }
      // Gone, so the next try adds a fresh script instead of a second copy.
      script.remove();
      reject(new Error("Twitch's player script loaded without a player."));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error("Twitch's player script didn't load."));
    };
    document.head.appendChild(script);
  });
  loading.catch(() => {
    loading = null;
  });
  return loading;
}

/** Forget a loaded or failed script (tests only). */
export function resetTwitchEmbedForTests(): void {
  loading = null;
}

/** A start time in Twitch's `time` format: `1h2m3s`. */
export function twitchTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}h${m}m${s}s`;
}
