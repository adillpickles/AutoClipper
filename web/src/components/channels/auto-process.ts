// The "auto-process new VODs" checker (#310). It runs in the app shell while AutoClipper is open
// in a tab, with the endpoints that exist (no server-side scheduling): for each tracked channel
// with the switch on it lists the channel's VODs and queues the ones Twitch created after the
// switch went on, with the default profile, a few at a time.
//
// Never twice: one check runs at a time across tabs (a Web Lock, or a short lease in
// localStorage where locks don't exist), tabs share one schedule (the last check's time is
// stored), and every VOD goes through the queue ledger (`queue-ledger.ts`), which records the
// job it got. A VOD that is analyzed, queued, running or claimed is skipped, and so is one whose
// job is gone (deleted in the Library: the checker never brings it back, the tile still can).
// One whose job failed for a reason that may pass (Twitch or the server was down), or whose
// request failed, is tried again 30 minutes after the failure, at most three times in all.
// Twitch doesn't list a stream that is still live (§ 9.7), so it's picked up on a later check
// once it ends. When this browser can't save the ledger, the checker queues nothing.

import type { ApiClient } from "@/lib/api/client";
import type { ChannelVod, JobSummary } from "@/lib/api/types";
import {
  isAutoProcessVod,
  readTrackedChannels,
  type TrackedChannel,
} from "@/lib/tracked-channels";

import { loadDefaultOptions, queueVods, type QueueClient } from "./queue";
import {
  elapsedSince,
  isPendingClaim,
  probeLedger,
  readLedger,
  type Ledger,
} from "./queue-ledger";
import { CHANNEL_VOD_LIMIT } from "./use-channel-feed";

/** How often tabs check (shared: a check in one tab counts for all). */
export const AUTO_CHECK_MS = 5 * 60_000;
/** The first check after the app opens waits this long, so pages load first. */
export const AUTO_FIRST_CHECK_MS = 15_000;
/** How often a tab looks whether a check is due. */
export const AUTO_TICK_MS = 60_000;
/** The most new VODs queued per channel in one check. */
export const AUTO_MAX_PER_CHANNEL = 3;
/**
 * The most jobs this browser auto-queued that are still waiting in line (the server's own queue
 * isn't counted); more wait for a later check.
 */
export const AUTO_MAX_WAITING = 4;
/** A failed job (or request) is tried again this long after it failed… */
export const AUTO_RETRY_AFTER_MS = 30 * 60_000;
/** …at most this many times in all. */
export const AUTO_MAX_ATTEMPTS = 3;

export const AUTO_LAST_CHECK_KEY = "autoclipper.auto-process.last-check";
export const AUTO_LEASE_KEY = "autoclipper.auto-process.lock";
const LOCK_NAME = "autoclipper-auto-process";
/** How long a fallback lease holds when its tab never releases it. */
const LEASE_MS = 2 * 60_000;

/** Failures that may pass on a later try (contract § 3.5). */
const RETRYABLE_FAILURES: ReadonlySet<string> = new Set([
  "upstream_unavailable",
  "interrupted",
  "internal_error",
]);

export type AutoClient = QueueClient &
  Pick<ApiClient, "getChannelVods" | "getJobStatuses">;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Whether a failed job's error is one worth trying again. */
function retryable(job: JobSummary): boolean {
  const code = job.error?.code ?? "";
  if (RETRYABLE_FAILURES.has(code)) return true;
  // A VOD still being recorded (a lookup's `vod_unsupported` with `reason: "live"`).
  return code === "vod_unsupported" && job.error?.details?.reason === "live";
}

/**
 * Whether the checker may queue this VOD now, by what the ledger knows of it. `statuses` holds
 * the status of the ledger's jobs; a job missing from it is gone from the server (deleted in
 * the Library), and the checker leaves the VOD alone.
 */
export function mayAutoQueue(
  videoId: string,
  ledger: Ledger,
  statuses: ReadonlyMap<string, JobSummary>,
  now: number,
): boolean {
  const entry = ledger[videoId];
  if (!entry) return true;
  if (isPendingClaim(entry, now)) return false;
  if (entry.attempts >= AUTO_MAX_ATTEMPTS) return false;
  if (entry.job_id === null) {
    // The last request failed (or its tab closed mid-request): wait, from then.
    return elapsedSince(entry.at, now) >= AUTO_RETRY_AFTER_MS;
  }
  const job = statuses.get(entry.job_id);
  if (!job || job.state !== "failed" || !retryable(job)) return false;
  // From when it failed (a job can run for hours before it does).
  return (
    Math.min(
      elapsedSince(job.finished_at ?? job.updated_at, now),
      elapsedSince(entry.at, now),
    ) >= AUTO_RETRY_AFTER_MS
  );
}

/** The VODs of a listing the switch should queue, newest first (before the ledger check). */
export function newAutoVods(
  channel: TrackedChannel,
  vods: readonly ChannelVod[],
): ChannelVod[] {
  return vods.filter(
    (vod) =>
      isAutoProcessVod(channel.auto_process, vod) &&
      !vod.analyzed &&
      !vod.active_job_id,
  );
}

/** How many auto-queued jobs are still waiting in line (or being asked for). */
export function autoWaiting(
  ledger: Ledger,
  statuses: ReadonlyMap<string, JobSummary>,
  now: number,
): number {
  let waiting = 0;
  for (const entry of Object.values(ledger)) {
    if (entry.by !== "auto") continue;
    if (isPendingClaim(entry, now)) waiting += 1;
    else if (entry.job_id && statuses.get(entry.job_id)?.state === "queued") {
      waiting += 1;
    }
  }
  return waiting;
}

export interface AutoQueued {
  channel: TrackedChannel;
  count: number;
}

/** Whether the channel's switch is still on (it may go off, or the channel go, mid-check). */
function stillOn(login: string): boolean {
  return readTrackedChannels().some(
    (entry) => entry.login === login && entry.auto_process !== null,
  );
}

/**
 * One check: list every channel with the switch on and queue its new VODs within the caps.
 * `isAlive` is asked before each request that queues something (the tab is going away).
 */
export async function runAutoCheck({
  client,
  now = () => Date.now(),
  isAlive = () => true,
}: {
  client: AutoClient;
  now?: () => number;
  isAlive?: () => boolean;
}): Promise<AutoQueued[]> {
  const channels = readTrackedChannels().filter(
    (channel) => channel.auto_process !== null,
  );
  if (channels.length === 0) return [];
  // It queues only what it can remember: without a ledger it could queue a VOD every check.
  if (!probeLedger()) return [];

  // 1. The listings, one channel at a time (Twitch asks are rate limited).
  const listings: Array<{ channel: TrackedChannel; vods: ChannelVod[] }> = [];
  for (const channel of channels) {
    if (!isAlive()) return [];
    try {
      const data = await client.getChannelVods(
        channel.login,
        CHANNEL_VOD_LIMIT,
      );
      const vods = newAutoVods(channel, data.vods);
      if (vods.length > 0) listings.push({ channel, vods });
    } catch {
      // Twitch or the server is down: the next check tries again.
    }
  }
  if (listings.length === 0) return [];

  // 2. What happened to the jobs the ledger remembers (only those that matter here).
  const ledger = readLedger();
  const candidateIds = new Set(
    listings.flatMap(({ vods }) => vods.map((vod) => vod.video_id)),
  );
  const jobIds = new Set<string>();
  for (const [videoId, entry] of Object.entries(ledger)) {
    if (!entry.job_id) continue;
    if (entry.by === "auto" || candidateIds.has(videoId)) {
      jobIds.add(entry.job_id);
    }
  }
  let statuses = new Map<string, JobSummary>();
  if (jobIds.size > 0) {
    try {
      const summaries = await client.getJobStatuses([...jobIds]);
      statuses = new Map(summaries.map((job) => [job.job_id, job]));
    } catch {
      // Without statuses a gone job and a queued one look alike: wait for the next check.
      return [];
    }
  }

  // 3. Queue within the caps.
  let waiting = autoWaiting(ledger, statuses, now());
  let profile: Awaited<ReturnType<typeof loadDefaultOptions>> | null = null;
  const queued: AutoQueued[] = [];
  for (const { channel, vods } of listings) {
    const room = Math.min(AUTO_MAX_PER_CHANNEL, AUTO_MAX_WAITING - waiting);
    if (room <= 0) break;
    const picks = vods
      .filter((vod) => mayAutoQueue(vod.video_id, ledger, statuses, now()))
      .slice(0, room);
    if (picks.length === 0) continue;
    if (!isAlive() || !stillOn(channel.login)) continue;
    profile ??= await loadDefaultOptions(client);
    const outcome = await queueVods(picks, {
      client,
      channel: channel.login,
      by: "auto",
      profile,
      shouldContinue: () => isAlive() && stillOn(channel.login),
      now,
    });
    const count = outcome.created.length;
    waiting += count;
    if (count > 0) queued.push({ channel, count });
  }
  return queued;
}

/** When a tab last ran a check (ms), or 0. */
export function lastAutoCheck(): number {
  const raw = storage()?.getItem(AUTO_LAST_CHECK_KEY) ?? null;
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) ? value : 0;
}

function recordAutoCheck(at: number): void {
  try {
    storage()?.setItem(AUTO_LAST_CHECK_KEY, String(at));
  } catch {
    // Without storage each tab keeps its own schedule; the ledger still holds.
  }
}

/**
 * Whether a check is due: none ran in any tab in the last `AUTO_CHECK_MS`. A last check in the
 * future (the clock moved back) doesn't hold the checker up.
 */
export function autoCheckDue(now: number): boolean {
  const last = lastAutoCheck();
  if (last > now) return true;
  // A little slack, so a tab that ticks just before the mark doesn't wait a whole extra tick.
  return now - last >= AUTO_CHECK_MS - AUTO_TICK_MS / 4;
}

interface Lease {
  owner: string;
  until: number;
}

function readLease(): Lease | null {
  try {
    const raw = storage()?.getItem(AUTO_LEASE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Lease>;
    return typeof value.owner === "string" && typeof value.until === "number"
      ? { owner: value.owner, until: value.until }
      : null;
  } catch {
    return null;
  }
}

/**
 * Run `task` while holding the checker's lock, or return null at once when another tab holds it.
 * Uses the Web Locks API where the browser has it, else a short lease in localStorage.
 */
export async function withAutoLock<T>(
  task: () => Promise<T>,
): Promise<T | null> {
  const locks =
    typeof navigator !== "undefined" && "locks" in navigator
      ? navigator.locks
      : undefined;
  if (locks?.request) {
    return locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) =>
      lock ? task() : null,
    );
  }
  const store = storage();
  if (!store) return task();
  const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const held = readLease();
  if (held && held.until > Date.now()) return null;
  try {
    store.setItem(
      AUTO_LEASE_KEY,
      JSON.stringify({ owner, until: Date.now() + LEASE_MS }),
    );
  } catch {
    return task();
  }
  if (readLease()?.owner !== owner) return null;
  try {
    return await task();
  } finally {
    if (readLease()?.owner === owner) store.removeItem(AUTO_LEASE_KEY);
  }
}

/**
 * A check if one is due, under the lock: records the check's time first, so other tabs don't
 * start one too. Null when nothing ran (not due, no channel with the switch on, or another tab
 * is checking).
 */
export async function runAutoCheckIfDue({
  client,
  now = () => Date.now(),
  isAlive = () => true,
}: {
  client: AutoClient;
  now?: () => number;
  isAlive?: () => boolean;
}): Promise<AutoQueued[] | null> {
  if (!readTrackedChannels().some((channel) => channel.auto_process !== null)) {
    return null;
  }
  return withAutoLock(async () => {
    // Read again under the lock: another tab may have just checked.
    if (!autoCheckDue(now())) return null;
    recordAutoCheck(now());
    return runAutoCheck({ client, now, isAlive });
  });
}
