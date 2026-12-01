// The VODs this browser queued from the Channels page or the auto-process checker, kept in
// localStorage (`autoclipper.channel-queue`) so every tab, reload and check sees them (#310).
//
// Queuing a VOD claims it first (a pending entry), then records the job it got, or marks the
// request as failed (keeping how many times the checker tried). A fresh claim blocks other
// claims for the same VOD, so two tabs (or a click during "Process all") never send it twice;
// one left by a tab that closed mid-request expires after a couple of minutes. The server also
// returns the existing job for a VOD that is already queued, running or done with the same
// options (contract § 3.1), so a lost claim can't make a second analysis either.
//
// The checker queues only what it can record here: when this browser can't save the ledger
// (private browsing, a full quota), it queues nothing (`ledgerWritable`).

import { useSyncExternalStore } from "react";

export const QUEUE_LEDGER_KEY = "autoclipper.channel-queue";
/** How long a claim without a job blocks the VOD (a request in flight in some tab). */
export const CLAIM_TTL_MS = 2 * 60_000;
/** The most entries kept (the newest). */
export const MAX_LEDGER_ENTRIES = 300;

export type QueuedBy = "manual" | "auto";

export interface LedgerEntry {
  /** The job the VOD got; null while the request is in flight or after it failed. */
  job_id: string | null;
  /** A request for it is in flight (claimed, not answered yet). */
  pending: boolean;
  /** The channel's login. */
  channel: string;
  by: QueuedBy;
  /** When it was last claimed, or when its last request failed (UTC ISO-8601). */
  at: string;
  /** How many times the auto checker has queued it (kept across failures). */
  attempts: number;
}

export type Ledger = Readonly<Record<string, LedgerEntry>>;

const EMPTY: Ledger = Object.freeze({});

let cachedRaw: string | null | undefined;
let cachedLedger: Ledger = EMPTY;
/** Whether the last write (or a probe) reached storage; unknown until one happens. */
let writable: boolean | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function parseEntry(value: unknown): LedgerEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.at !== "string" || Number.isNaN(Date.parse(entry.at))) {
    return null;
  }
  const jobId =
    typeof entry.job_id === "string" && entry.job_id ? entry.job_id : null;
  return {
    job_id: jobId,
    pending:
      typeof entry.pending === "boolean" ? entry.pending : jobId === null,
    channel: typeof entry.channel === "string" ? entry.channel : "",
    by: entry.by === "auto" ? "auto" : "manual",
    at: entry.at,
    attempts:
      typeof entry.attempts === "number" && Number.isFinite(entry.attempts)
        ? Math.max(0, Math.floor(entry.attempts))
        : 0,
  };
}

/** Parse the stored JSON, dropping broken entries. */
export function parseLedger(raw: string | null): Ledger {
  if (!raw) return EMPTY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return EMPTY;
  }
  const ledger: Record<string, LedgerEntry> = {};
  for (const [videoId, value] of Object.entries(parsed)) {
    const entry = parseEntry(value);
    if (entry && videoId) ledger[videoId] = entry;
  }
  return ledger;
}

export function readLedger(): Ledger {
  const store = storage();
  if (!store) return cachedLedger;
  let raw: string | null;
  try {
    raw = store.getItem(QUEUE_LEDGER_KEY);
  } catch {
    return cachedLedger;
  }
  if (raw === cachedRaw) return cachedLedger;
  cachedRaw = raw;
  cachedLedger = parseLedger(raw);
  return cachedLedger;
}

function write(ledger: Record<string, LedgerEntry>): void {
  // Keep the newest entries only.
  const entries = Object.entries(ledger)
    .sort(([, a], [, b]) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, MAX_LEDGER_ENTRIES);
  const next: Record<string, LedgerEntry> = Object.fromEntries(entries);
  const raw = entries.length === 0 ? null : JSON.stringify(next);
  cachedRaw = raw;
  cachedLedger = entries.length === 0 ? EMPTY : next;
  const store = storage();
  let saved = false;
  if (store) {
    try {
      if (raw === null) store.removeItem(QUEUE_LEDGER_KEY);
      else store.setItem(QUEUE_LEDGER_KEY, raw);
      saved = true;
    } catch {
      // Private browsing or a full quota: this tab keeps its copy, the checker stops.
    }
  }
  writable = saved;
  for (const listener of listeners) listener();
}

/**
 * Whether this browser can save the ledger. Without it the checker can't remember what it
 * queued, so it queues nothing (a tile or "Process all" still can: the server reuses jobs).
 */
export function ledgerWritable(): boolean {
  return writable ?? probeLedger();
}

/** Try a write now (the checker does before each check, so freed space is noticed). */
export function probeLedger(): boolean {
  const before = writable;
  const store = storage();
  if (!store) {
    writable = false;
  } else {
    const probe = `${QUEUE_LEDGER_KEY}.probe`;
    try {
      store.setItem(probe, "1");
      store.removeItem(probe);
      writable = true;
    } catch {
      writable = false;
    }
  }
  if (before !== undefined && before !== writable) {
    for (const listener of listeners) listener();
  }
  return writable;
}

/** Milliseconds from `iso` to `now`; a time in the future (the clock moved back) is long ago. */
export function elapsedSince(
  iso: string | null | undefined,
  now: number,
): number {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(at) || at > now ? Infinity : now - at;
}

/** Whether a claim is a request still in flight somewhere. */
export function isPendingClaim(entry: LedgerEntry, now: number): boolean {
  return entry.pending && elapsedSince(entry.at, now) < CLAIM_TTL_MS;
}

/**
 * Claim a VOD before asking for its job. False when another claim is in flight for it, so the
 * caller skips it, and for the checker when the claim couldn't be saved. A claim replaces an
 * older entry (a failed job being tried again) and keeps its attempt count.
 */
export function claimVod(
  videoId: string,
  channel: string,
  by: QueuedBy,
  now: Date = new Date(),
): boolean {
  const ledger = readLedger();
  const previous = ledger[videoId];
  if (previous && isPendingClaim(previous, now.getTime())) return false;
  if (by === "auto" && !ledgerWritable()) return false;
  write({
    ...ledger,
    [videoId]: {
      job_id: null,
      pending: true,
      channel,
      by,
      at: now.toISOString(),
      attempts: (previous?.attempts ?? 0) + (by === "auto" ? 1 : 0),
    },
  });
  return by !== "auto" || ledgerWritable();
}

/** Record the job a claimed VOD got. */
export function settleVod(videoId: string, jobId: string): void {
  const ledger = readLedger();
  const entry = ledger[videoId];
  if (!entry) return;
  write({
    ...ledger,
    [videoId]: { ...entry, job_id: jobId, pending: false },
  });
}

/**
 * A claimed VOD's request failed: it's free to claim again, and the checker waits before trying
 * (from now) and still counts the attempt.
 */
export function releaseVod(videoId: string, now: Date = new Date()): void {
  const ledger = readLedger();
  const entry = ledger[videoId];
  if (!entry) return;
  write({
    ...ledger,
    [videoId]: {
      ...entry,
      job_id: null,
      pending: false,
      at: now.toISOString(),
    },
  });
}

export function subscribeLedger(listener: () => void): () => void {
  listeners.add(listener);
  function onStorage(event: StorageEvent) {
    if (event.key === QUEUE_LEDGER_KEY || event.key === null) listener();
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

function serverSnapshot(): Ledger {
  return EMPTY;
}

/** The ledger, re-rendering when any tab changes it. */
export function useLedger(): Ledger {
  return useSyncExternalStore(subscribeLedger, readLedger, serverSnapshot);
}

/** Whether the ledger can be saved, re-rendering when that changes. */
export function useLedgerWritable(): boolean {
  return useSyncExternalStore(subscribeLedger, ledgerWritable, () => true);
}

/** For tests: forget the cached copy and what's known about storage. */
export function resetLedgerCache(): void {
  cachedRaw = undefined;
  cachedLedger = EMPTY;
  writable = undefined;
}
