// The channels a user follows on the Channels page, kept in this browser's localStorage
// (`autoclipper.tracked-channels`, at most 12). Each entry also remembers which VODs were
// shown at earlier visits, so the page can mark the ones published since then as new, and
// whether its "auto-process new VODs" switch is on (the shell's checker reads it, #310).
//
// A per-tab record lives in sessionStorage: the seen VODs as they were when this tab first
// listed each channel (the "before this visit" set, so the marks survive opening a VOD and
// coming back).
//
// Only a link that asks for it tracks a channel (`trackChannelHref`, with `&track=1`); the
// Channels page drops the flag once it has acted on it, so Back to a `?channel=` URL never
// tracks anything, in any tab.

import { useSyncExternalStore } from "react";

import { channelInfoKey, isYouTubeChannel } from "@/lib/api/channel";
import type { ChannelInfo } from "@/lib/api/types";

export const TRACKED_CHANNELS_KEY = "autoclipper.tracked-channels";
export const VISIT_BASELINE_KEY = "autoclipper.channels.visit";
/** The query flag that asks the Channels page to track `?channel=`. */
export const TRACK_PARAM = "track";
export const MAX_TRACKED_CHANNELS = 12;
/** How many seen VOD IDs each channel keeps (newest first); the page lists at most 20. */
export const MAX_SEEN_VODS = 100;

/**
 * A channel's "auto-process new VODs" switch, while it's on. A VOD counts as new when Twitch
 * created it after `after`, the newest VOD listed when the switch went on (or any VOD, when the
 * channel had none then). A stream that was live then isn't listed yet, so it counts as new
 * once it ends. A damaged `after` is read as `since`: unknown never means "queue everything".
 */
export interface AutoProcess {
  /** When the switch went on (UTC ISO-8601). */
  since: string;
  /** `created_at` of the newest VOD listed then, or null when there was none. */
  after: string | null;
}

export interface TrackedChannel {
  /** The key: a lowercase Twitch login, or a YouTube channel's `yt:` and its ID. */
  login: string;
  display_name: string;
  profile_image_url: string | null;
  /** When it was tracked (UTC ISO-8601). */
  added_at: string;
  /**
   * The VOD IDs listed at earlier visits, newest first; `null` until its VODs first load, so a
   * channel's first listing marks nothing as new.
   */
  seen_vod_ids: string[] | null;
  /** Set while new VODs are queued automatically; `null` when the switch is off. */
  auto_process: AutoProcess | null;
}

export type TrackResult = "added" | "updated" | "full";

const EMPTY: readonly TrackedChannel[] = [];
const LOGIN_PATTERN = /^(?:[a-z0-9][a-z0-9_]{0,24}|yt:UC[A-Za-z0-9_-]{22})$/;

type NamedChannel = Pick<
  ChannelInfo,
  "login" | "display_name" | "profile_image_url"
> &
  Partial<Pick<ChannelInfo, "platform" | "broadcaster_id">>;

/** A key as it's stored: logins in lower case, YouTube IDs with their case. */
function storedKey(login: string): string {
  const trimmed = login.trim();
  return isYouTubeChannel(trimmed) ? trimmed : trimmed.toLowerCase();
}

let cachedRaw: string | null | undefined;
let cachedChannels: readonly TrackedChannel[] = EMPTY;
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function session(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function readSessionJson(key: string): unknown {
  try {
    const raw = session()?.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeSessionJson(key: string, value: unknown): void {
  try {
    session()?.setItem(key, JSON.stringify(value));
  } catch {
    // Private browsing or a full quota: the per-tab records are a nicety.
  }
}

/** A link that opens the Channels page on `login` and tracks it if it isn't yet. */
export function trackChannelHref(login: string): string {
  return `/channels?channel=${encodeURIComponent(login)}&${TRACK_PARAM}=1`;
}

function readBaselines(): Record<string, string[] | null> {
  const value = readSessionJson(VISIT_BASELINE_KEY);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const baselines: Record<string, string[] | null> = {};
  for (const [login, ids] of Object.entries(value)) {
    baselines[login] = Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === "string")
      : null;
  }
  return baselines;
}

/**
 * The VODs seen before this tab's visit: the channel's stored seen IDs the first time this tab
 * asks, the same set for the rest of the tab's life. `null` when the channel had never been
 * listed then, until `startVisitBaseline` sets it from the channel's first listing.
 */
export function visitBaseline(login: string): ReadonlySet<string> | null {
  const key = storedKey(login);
  const baselines = readBaselines();
  if (!(key in baselines)) {
    baselines[key] =
      readTrackedChannels().find((entry) => entry.login === key)
        ?.seen_vod_ids ?? null;
    writeSessionJson(VISIT_BASELINE_KEY, baselines);
  }
  const ids = baselines[key];
  return ids ? new Set(ids) : null;
}

/**
 * A channel's first listing in this tab, when it had never been listed before (just tracked
 * here or elsewhere): its VODs become this visit's baseline, so ones that appear later in the
 * same visit (the 10-minute refresh) are marked new. A baseline already set is kept.
 */
export function startVisitBaseline(
  login: string,
  videoIds: readonly string[],
): void {
  const key = storedKey(login);
  const baselines = readBaselines();
  if (baselines[key]) return;
  baselines[key] = [...new Set(videoIds)];
  writeSessionJson(VISIT_BASELINE_KEY, baselines);
}

function forgetBaseline(login: string): void {
  const baselines = readBaselines();
  if (!(login in baselines)) return;
  delete baselines[login];
  writeSessionJson(VISIT_BASELINE_KEY, baselines);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function parseAutoProcess(value: unknown): AutoProcess | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (!isTimestamp(entry.since)) return null;
  return {
    since: entry.since,
    // Only an explicit null means "the channel had no VODs"; anything else broken falls back.
    after:
      entry.after === null
        ? null
        : isTimestamp(entry.after)
          ? entry.after
          : entry.since,
  };
}

function parseEntry(value: unknown): TrackedChannel | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  const login = typeof entry.login === "string" ? storedKey(entry.login) : "";
  if (!LOGIN_PATTERN.test(login)) return null;
  const displayName =
    typeof entry.display_name === "string" && entry.display_name.trim()
      ? entry.display_name.trim()
      : login;
  const seen = Array.isArray(entry.seen_vod_ids)
    ? entry.seen_vod_ids
        .filter((id): id is string => typeof id === "string" && id !== "")
        .slice(0, MAX_SEEN_VODS)
    : null;
  return {
    login,
    display_name: displayName,
    profile_image_url:
      typeof entry.profile_image_url === "string" && entry.profile_image_url
        ? entry.profile_image_url
        : null,
    added_at: typeof entry.added_at === "string" ? entry.added_at : "",
    seen_vod_ids: seen,
    auto_process: parseAutoProcess(entry.auto_process),
  };
}

/** Parse the stored JSON, dropping broken entries and duplicates and keeping the first 12. */
export function parseTrackedChannels(raw: string | null): TrackedChannel[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const channels: TrackedChannel[] = [];
  const logins = new Set<string>();
  for (const value of parsed) {
    const entry = parseEntry(value);
    if (!entry || logins.has(entry.login)) continue;
    logins.add(entry.login);
    channels.push(entry);
    if (channels.length === MAX_TRACKED_CHANNELS) break;
  }
  return channels;
}

/** The tracked channels in the order they were added (a stable array between changes). */
export function readTrackedChannels(): readonly TrackedChannel[] {
  const store = storage();
  if (!store) return cachedChannels;
  let raw: string | null;
  try {
    raw = store.getItem(TRACKED_CHANNELS_KEY);
  } catch {
    return cachedChannels;
  }
  if (raw === cachedRaw) return cachedChannels;
  cachedRaw = raw;
  cachedChannels = raw ? parseTrackedChannels(raw) : EMPTY;
  return cachedChannels;
}

function write(channels: readonly TrackedChannel[]): void {
  const store = storage();
  const raw = channels.length === 0 ? null : JSON.stringify(channels);
  cachedRaw = raw;
  cachedChannels = channels.length === 0 ? EMPTY : channels;
  if (store) {
    try {
      if (raw === null) store.removeItem(TRACKED_CHANNELS_KEY);
      else store.setItem(TRACKED_CHANNELS_KEY, raw);
    } catch {
      // Private browsing or a full quota: keep the list for this page only. Remember what the
      // storage really holds so the next read keeps using the in-memory list.
      try {
        cachedRaw = store.getItem(TRACKED_CHANNELS_KEY);
      } catch {
        cachedRaw = undefined;
      }
    }
  }
  for (const listener of listeners) listener();
}

/**
 * Track a channel (added last), or refresh the name and avatar of one already tracked.
 * Returns `"full"` without changing anything when 12 are tracked.
 */
export function trackChannel(
  channel: NamedChannel,
  now: Date = new Date(),
): TrackResult {
  const login = channelInfoKey(channel);
  const channels = readTrackedChannels();
  const index = channels.findIndex((entry) => entry.login === login);
  if (index >= 0) {
    updateChannelInfo(channel);
    return "updated";
  }
  if (channels.length >= MAX_TRACKED_CHANNELS) return "full";
  write([
    ...channels,
    {
      login,
      display_name:
        (typeof channel.display_name === "string"
          ? channel.display_name.trim()
          : "") || login,
      profile_image_url: channel.profile_image_url,
      added_at: now.toISOString(),
      seen_vod_ids: null,
      auto_process: null,
    },
  ]);
  return "added";
}

/** Stop tracking a channel. */
export function untrackChannel(login: string): void {
  const key = storedKey(login);
  const channels = readTrackedChannels();
  if (!channels.some((entry) => entry.login === key)) return;
  forgetBaseline(key);
  write(channels.filter((entry) => entry.login !== key));
}

/** Keep a tracked channel's name and avatar current (a no-op for an untracked one). */
export function updateChannelInfo(channel: NamedChannel): void {
  const login = channelInfoKey(channel);
  const channels = readTrackedChannels();
  const index = channels.findIndex((entry) => entry.login === login);
  if (index < 0) return;
  const current = channels[index];
  const displayName =
    (typeof channel.display_name === "string"
      ? channel.display_name.trim()
      : "") || current.display_name;
  if (
    current.display_name === displayName &&
    current.profile_image_url === channel.profile_image_url
  ) {
    return;
  }
  const next = [...channels];
  next[index] = {
    ...current,
    display_name: displayName,
    profile_image_url: channel.profile_image_url,
  };
  write(next);
}

/**
 * Remember that these VODs (newest first) were shown, for the next visit's "New" marks. The
 * page marks every VOD of a channel's first listing, so older VODs never count as new later,
 * and after that only the VODs it shows.
 */
export function markVodsSeen(login: string, videoIds: readonly string[]): void {
  const key = storedKey(login);
  const channels = readTrackedChannels();
  const index = channels.findIndex((entry) => entry.login === key);
  if (index < 0) return;
  const current = channels[index];
  const previous = current.seen_vod_ids ?? [];
  const known = new Set(previous);
  const added = [...new Set(videoIds)].filter((id) => !known.has(id));
  // Nothing new to remember (the stored order is kept, so repeated calls write nothing).
  if (current.seen_vod_ids !== null && added.length === 0) return;
  const merged = [...added, ...previous].slice(0, MAX_SEEN_VODS);
  const next = [...channels];
  next[index] = { ...current, seen_vod_ids: merged };
  write(next);
}

/**
 * Turn a channel's "auto-process new VODs" switch on or off (a no-op for an untracked channel).
 * On, `newestCreatedAt` is the `created_at` of the newest VOD listed now (null when the channel
 * has none): only VODs Twitch creates after it are queued, never the ones already there.
 */
export function setAutoProcess(
  login: string,
  on: boolean,
  newestCreatedAt: string | null = null,
  now: Date = new Date(),
): void {
  const key = storedKey(login);
  const channels = readTrackedChannels();
  const index = channels.findIndex((entry) => entry.login === key);
  if (index < 0) return;
  const current = channels[index];
  if (on === (current.auto_process !== null)) return;
  const since = now.toISOString();
  const next = [...channels];
  next[index] = {
    ...current,
    auto_process: on
      ? {
          since,
          after:
            newestCreatedAt === null
              ? null
              : isTimestamp(newestCreatedAt)
                ? newestCreatedAt
                : since,
        }
      : null,
  };
  write(next);
}

/** Whether a VOD is one the channel's switch should queue: created after it went on. */
export function isAutoProcessVod(
  auto: AutoProcess | null,
  vod: { created_at: string | null },
): boolean {
  if (auto === null) return false;
  if (auto.after === null) return true;
  const created = Date.parse(vod.created_at ?? "");
  return !Number.isNaN(created) && created > Date.parse(auto.after);
}

/**
 * Whether a VOD counts as new: it wasn't listed at an earlier visit. With no earlier visit
 * (`seen` is null) nothing is new.
 */
export function isNewVod(
  seen: ReadonlySet<string> | null,
  videoId: string,
): boolean {
  return seen !== null && !seen.has(videoId);
}

export function subscribeTrackedChannels(listener: () => void): () => void {
  listeners.add(listener);
  function onStorage(event: StorageEvent) {
    // Another tab changed the list (or cleared storage).
    if (event.key === TRACKED_CHANNELS_KEY || event.key === null) listener();
  }
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

function serverSnapshot(): readonly TrackedChannel[] {
  return EMPTY;
}

/** The tracked channels, re-rendering on every change (empty during server rendering). */
export function useTrackedChannels(): readonly TrackedChannel[] {
  return useSyncExternalStore(
    subscribeTrackedChannels,
    readTrackedChannels,
    serverSnapshot,
  );
}
