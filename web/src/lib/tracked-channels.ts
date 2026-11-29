// The channels a user follows on the Channels page, kept in this browser's localStorage
// (`autoclipper.tracked-channels`, at most 12). Each entry also remembers which VODs were
// listed at earlier visits, so the page can mark the ones published since then as new.

import { useSyncExternalStore } from "react";

import type { ChannelInfo } from "@/lib/api/types";

export const TRACKED_CHANNELS_KEY = "autoclipper.tracked-channels";
export const MAX_TRACKED_CHANNELS = 12;
/** How many seen VOD IDs each channel keeps (newest first); the page lists at most 20. */
export const MAX_SEEN_VODS = 100;

export interface TrackedChannel {
  /** Lowercase Twitch login; the key. */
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
}

export type TrackResult = "added" | "updated" | "full";

const EMPTY: readonly TrackedChannel[] = [];
const LOGIN_PATTERN = /^[a-z0-9][a-z0-9_]{0,24}$/;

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

function parseEntry(value: unknown): TrackedChannel | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  const login =
    typeof entry.login === "string" ? entry.login.trim().toLowerCase() : "";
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
  if (!store) return EMPTY;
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
      // Private browsing or a full quota: keep the list for this page only.
    }
  }
  for (const listener of listeners) listener();
}

/**
 * Track a channel (added last), or refresh the name and avatar of one already tracked.
 * Returns `"full"` without changing anything when 12 are tracked.
 */
export function trackChannel(
  channel: Pick<ChannelInfo, "login" | "display_name" | "profile_image_url">,
  now: Date = new Date(),
): TrackResult {
  const login = channel.login.trim().toLowerCase();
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
      display_name: channel.display_name || login,
      profile_image_url: channel.profile_image_url,
      added_at: now.toISOString(),
      seen_vod_ids: null,
    },
  ]);
  return "added";
}

/** Stop tracking a channel. */
export function untrackChannel(login: string): void {
  const key = login.trim().toLowerCase();
  const channels = readTrackedChannels();
  if (!channels.some((entry) => entry.login === key)) return;
  write(channels.filter((entry) => entry.login !== key));
}

/** Keep a tracked channel's name and avatar current (a no-op for an untracked one). */
export function updateChannelInfo(
  channel: Pick<ChannelInfo, "login" | "display_name" | "profile_image_url">,
): void {
  const login = channel.login.trim().toLowerCase();
  const channels = readTrackedChannels();
  const index = channels.findIndex((entry) => entry.login === login);
  if (index < 0) return;
  const current = channels[index];
  const displayName = channel.display_name || current.display_name;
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

/** Remember that these VODs (newest first) were listed, for the next visit's "New" marks. */
export function markVodsSeen(login: string, videoIds: readonly string[]): void {
  const key = login.trim().toLowerCase();
  const channels = readTrackedChannels();
  const index = channels.findIndex((entry) => entry.login === key);
  if (index < 0) return;
  const current = channels[index];
  const previous = current.seen_vod_ids ?? [];
  const merged = [...new Set([...videoIds, ...previous])].slice(
    0,
    MAX_SEEN_VODS,
  );
  if (
    current.seen_vod_ids !== null &&
    merged.length === previous.length &&
    merged.every((id, i) => id === previous[i])
  ) {
    return;
  }
  const next = [...channels];
  next[index] = { ...current, seen_vod_ids: merged };
  write(next);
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
