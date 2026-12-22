"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
} from "@/lib/api/client";
import { channelInfoKey, isYouTubeChannel } from "@/lib/api/channel";
import {
  missingCredentials,
  SERVER_UNREACHABLE_MESSAGE,
  TWITCH_CREDENTIALS_MESSAGE,
} from "@/lib/api/errors";
import type { ChannelVodsResponse } from "@/lib/api/types";
import { schedulePoll } from "@/lib/poll";
import {
  markVodsSeen,
  readTrackedChannels,
  startVisitBaseline,
  updateChannelInfo,
  visitBaseline,
} from "@/lib/tracked-channels";

import { createTaskPool, type TaskPool } from "./task-pool";
import {
  MISSING_JOB,
  tileJobFrom,
  watchedJobIds,
  type TileJob,
  type TileJobEntry,
} from "./vod-state";

/** How often the tracked channels are listed again while the page is visible. */
export const CHANNEL_REFRESH_MS = 10 * 60_000;
/** A window focus lists them again only if the last listing is at least this old. */
export const FOCUS_REFRESH_MIN_MS = 30_000;
/** VODs listed per channel (the API's default page). */
export const CHANNEL_VOD_LIMIT = 20;

export interface ChannelLoadError {
  kind: "not_found" | "no_credentials" | "unavailable";
  /** Plain words for the page; for `no_credentials` it names no settings (`missing` does). */
  message: string;
  /** The missing settings, for `no_credentials`. */
  missing: string[];
}

export type ChannelLoad =
  | { status: "loading" }
  | {
      status: "loaded";
      data: ChannelVodsResponse;
      /** VOD IDs shown before this tab's visit; null on the channel's first listing. */
      seen: ReadonlySet<string> | null;
    }
  | { status: "error"; error: ChannelLoadError };

export function channelLoadError(error: unknown): ChannelLoadError {
  if (error instanceof ApiRequestError) {
    const { code, message } = error.error;
    if (code === "channel_not_found" || code === "invalid_channel") {
      return { kind: "not_found", message, missing: [] };
    }
    if (code === "twitch_credentials_missing") {
      return {
        kind: "no_credentials",
        message: TWITCH_CREDENTIALS_MESSAGE,
        missing: missingCredentials(error.error),
      };
    }
    return { kind: "unavailable", message, missing: [] };
  }
  return {
    kind: "unavailable",
    message: SERVER_UNREACHABLE_MESSAGE,
    missing: [],
  };
}

/** How many channel listings run at once (the browser shares ~6 connections per host). */
export const CHANNEL_FETCH_CONCURRENCY = 3;

/**
 * The logins in display order, with the selected channel's moved to the front and YouTube's to
 * the end: YouTube answers more slowly, and mustn't keep the Twitch channels waiting.
 */
function selectedFirst(
  logins: readonly string[],
  selected: string | null,
): string[] {
  const place = (login: string) =>
    login === selected ? 0 : isYouTubeChannel(login) ? 2 : 1;
  return [...logins].sort((a, b) => place(a) - place(b));
}

/**
 * Lists every tracked channel's recent VODs: once when it's tracked, again on window focus
 * (at most every 30 s) and every 10 minutes while the page is visible. At most three listings
 * run at once, the selected channel's first, so the status polls aren't kept waiting. A
 * failed background refresh keeps the last listing. The VODs shown before this tab's visit
 * mark the new ones; a channel's first listing is remembered as seen in full, and is this
 * visit's baseline when the tab had none.
 */
export function useChannelFeed(
  logins: readonly string[],
  selected: string | null = null,
): {
  loads: Readonly<Record<string, ChannelLoad>>;
  /** List one channel again (or all with no argument), showing a loading state on errors. */
  reload: (login?: string) => void;
  /** Use a listing fetched elsewhere (the add-channel lookup). */
  seed: (data: ChannelVodsResponse) => void;
} {
  const [loads, setLoads] = useState<Record<string, ChannelLoad>>({});
  const loadsRef = useRef(loads);
  const seqRef = useRef(new Map<string, number>());
  // Listings waiting for a slot, and whether a failure may replace what's shown.
  const queuedRef = useRef(new Map<string, { silent: boolean }>());
  const poolRef = useRef<TaskPool<string> | null>(null);
  const lastRefreshAt = useRef(0);
  const loginsRef = useRef(logins);
  const selectedRef = useRef(selected);
  useEffect(() => {
    loginsRef.current = logins;
    selectedRef.current = selected;
  }, [logins, selected]);
  // Listings still queued when the page goes away don't start.
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const update = useCallback((login: string, load: ChannelLoad | undefined) => {
    // Keep the ref current synchronously, so a listing seeded in the same tick as a new
    // tracked channel isn't fetched again by the effect below.
    const next = { ...loadsRef.current };
    if (load === undefined) delete next[login];
    else next[login] = load;
    loadsRef.current = next;
    setLoads(next);
  }, []);

  const accept = useCallback(
    (login: string, data: ChannelVodsResponse) => {
      // Read before marking anything, so a first listing has no baseline and nothing is new.
      const seen = visitBaseline(login);
      const ids = data.vods.map((vod) => vod.video_id);
      const stored = readTrackedChannels().find(
        (entry) => entry.login === login,
      );
      if (stored && stored.seen_vod_ids === null) markVodsSeen(login, ids);
      // A channel this tab lists for the first time (tracked here, say): what it lists now is
      // the baseline, so VODs a later refresh finds in this visit are marked new.
      if (seen === null) startVisitBaseline(login, ids);
      updateChannelInfo(data.channel);
      update(login, { status: "loaded", data, seen });
    },
    [update],
  );

  const run = useCallback(
    async (login: string) => {
      const silent = queuedRef.current.get(login)?.silent ?? true;
      queuedRef.current.delete(login);
      if (!alive.current || !loginsRef.current.includes(login)) return;
      const seq = (seqRef.current.get(login) ?? 0) + 1;
      seqRef.current.set(login, seq);
      try {
        const data = await getApiClient().getChannelVods(
          login,
          CHANNEL_VOD_LIMIT,
        );
        if (seqRef.current.get(login) !== seq) return;
        if (!loginsRef.current.includes(login)) return;
        accept(login, data);
      } catch (error) {
        if (seqRef.current.get(login) !== seq) return;
        if (!loginsRef.current.includes(login)) return;
        const latest = loadsRef.current[login];
        if (silent && latest?.status === "loaded") return;
        update(login, { status: "error", error: channelLoadError(error) });
      }
    },
    [accept, update],
  );

  const request = useCallback(
    (login: string, { silent }: { silent: boolean }) => {
      const current = loadsRef.current[login];
      if (!silent || current === undefined || current.status === "error") {
        update(login, { status: "loading" });
      }
      const queued = queuedRef.current.get(login);
      queuedRef.current.set(login, {
        silent: silent && (queued?.silent ?? true),
      });
      poolRef.current ??= createTaskPool(CHANNEL_FETCH_CONCURRENCY, run);
      poolRef.current.add(login, { first: login === selectedRef.current });
    },
    [run, update],
  );

  const refreshAll = useCallback(
    (silent: boolean) => {
      lastRefreshAt.current = Date.now();
      for (const login of selectedFirst(
        loginsRef.current,
        selectedRef.current,
      )) {
        request(login, { silent });
      }
    },
    [request],
  );

  // List newly tracked channels; forget untracked ones.
  const loginsKey = logins.join(",");
  useEffect(() => {
    const wanted = new Set(
      selectedFirst(loginsKey ? loginsKey.split(",") : [], selectedRef.current),
    );
    for (const login of Object.keys(loadsRef.current)) {
      if (!wanted.has(login)) {
        seqRef.current.delete(login);
        queuedRef.current.delete(login);
        poolRef.current?.remove(login);
        update(login, undefined);
      }
    }
    for (const login of wanted) {
      if (loadsRef.current[login] === undefined) {
        lastRefreshAt.current = Date.now();
        request(login, { silent: false });
      }
    }
  }, [loginsKey, request, update]);

  // A channel picked while its listing waits for a slot goes to the front.
  useEffect(() => {
    if (selected && queuedRef.current.has(selected)) {
      poolRef.current?.add(selected, { first: true });
    }
  }, [selected]);

  // Refresh on focus and every 10 minutes while visible (a hidden tab catches up when shown).
  useEffect(() => {
    let stale = false;
    function due(minAgeMs: number) {
      return Date.now() - lastRefreshAt.current >= minAgeMs;
    }
    function onFocus() {
      if (due(FOCUS_REFRESH_MIN_MS)) refreshAll(true);
    }
    function onVisibility() {
      if (document.visibilityState === "visible" && stale) {
        stale = false;
        refreshAll(true);
      }
    }
    const timer = setInterval(() => {
      if (!due(CHANNEL_REFRESH_MS - 1000)) return;
      if (document.visibilityState === "visible") refreshAll(true);
      else stale = true;
    }, CHANNEL_REFRESH_MS / 10);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshAll]);

  const reload = useCallback(
    (login?: string) => {
      if (login) request(login, { silent: false });
      else refreshAll(false);
    },
    [request, refreshAll],
  );

  const seed = useCallback(
    (data: ChannelVodsResponse) => {
      const login = channelInfoKey(data.channel);
      seqRef.current.set(login, (seqRef.current.get(login) ?? 0) + 1);
      queuedRef.current.delete(login);
      poolRef.current?.remove(login);
      accept(login, data);
    },
    [accept],
  );

  return { loads, reload, seed };
}

// Back off on network errors (2, 4, 8 s, capped at 10 s), as every poller does (§ 9.1).
const FIRST_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 10_000;

/**
 * The latest status of the jobs behind running and queued tiles: checked together with
 * `POST /jobs/status` at once and every 2 s while any is queued or running. A job the server
 * no longer has is marked missing, so its tile falls back to the listing.
 */
export function useJobStatuses(jobIds: readonly string[]): {
  jobs: Readonly<Record<string, TileJobEntry>>;
  /** Record a job this page just created. */
  remember: (job: TileJob) => void;
} {
  const [jobs, setJobs] = useState<Record<string, TileJobEntry>>({});
  const watchKey = watchedJobIds(jobIds, jobs).join(",");

  useEffect(() => {
    if (!watchKey) return;
    const ids = watchKey.split(",");
    let cancelled = false;
    let cancelTimer: (() => void) | undefined;
    let backoff = FIRST_BACKOFF_MS;

    async function poll() {
      let delay = POLL_INTERVAL_MS;
      let options = {};
      try {
        const summaries = await getApiClient().getJobStatuses(ids);
        if (cancelled) return;
        backoff = FIRST_BACKOFF_MS;
        const found = new Map(
          summaries.map((summary) => [summary.job_id, summary]),
        );
        setJobs((previous) => {
          const next = { ...previous };
          for (const id of ids) {
            const summary = found.get(id);
            next[id] = summary ? tileJobFrom(summary) : MISSING_JOB;
          }
          return next;
        });
      } catch {
        if (cancelled) return;
        delay = backoff;
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        options = { backoff: true };
      }
      cancelTimer = schedulePoll(() => void poll(), delay, options);
    }

    void poll();
    return () => {
      cancelled = true;
      cancelTimer?.();
    };
  }, [watchKey]);

  const remember = useCallback((job: TileJob) => {
    setJobs((previous) => ({ ...previous, [job.job_id]: job }));
  }, []);

  return { jobs, remember };
}
