// Video uploads that outlive the page that started them (#263). The start page attaches a file
// and starts streaming it to the server (`POST /uploads`, contract § 3.1a); the setup page reads
// the same upload by its key, shows its progress and waits for it before creating the job.
// The state lives in this module, so it survives client-side navigation. A finished upload's
// server ID is also kept in sessionStorage, so a reload of the setup page can still use it; an
// upload that was still running when the page reloaded is gone (the browser drops the request).

import { useSyncExternalStore } from "react";

import { ApiRequestError, getApiClient } from "@/lib/api/client";
import { SERVER_UNREACHABLE_MESSAGE } from "@/lib/api/errors";
import type { UploadProgress, VideoUpload } from "@/lib/api/types";

export type UploadStatus = "uploading" | "done" | "failed" | "cancelled";

export interface UploadEntry {
  /** The store's own key (`local_<random>`), used in the setup page's URL. */
  key: string;
  filename: string;
  size: number;
  status: UploadStatus;
  progress: UploadProgress | null;
  /** The server's upload once `done`. */
  upload: VideoUpload | null;
  /** Why it failed, in one sentence. */
  error: string | null;
}

interface Internal {
  entry: UploadEntry;
  /** Null for an upload restored from sessionStorage (it can't be retried). */
  file: File | null;
  controller: AbortController | null;
  done: Promise<VideoUpload> | null;
}

const SESSION_KEY = "autoclipper.uploads";
const FAILED_MESSAGE = `Upload failed before finishing. ${SERVER_UNREACHABLE_MESSAGE}`;
const CANCELLED_MESSAGE = "The upload was cancelled.";

const uploads = new Map<string, Internal>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function update(key: string, patch: Partial<UploadEntry>) {
  const item = uploads.get(key);
  if (!item) return;
  item.entry = { ...item.entry, ...patch };
  emit();
}

function randomKey(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return `local_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function readSession(): Record<string, VideoUpload> {
  try {
    const raw = globalThis.sessionStorage?.getItem(SESSION_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, VideoUpload>)
      : {};
  } catch {
    return {};
  }
}

function writeSession(key: string, upload: VideoUpload | null) {
  try {
    const saved = readSession();
    if (upload) saved[key] = upload;
    else delete saved[key];
    globalThis.sessionStorage?.setItem(SESSION_KEY, JSON.stringify(saved));
  } catch {
    // Storage full or blocked: the upload still works until the page reloads.
  }
}

function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AbortError"
  );
}

function run(key: string): Promise<VideoUpload> {
  const item = uploads.get(key);
  if (!item?.file) return Promise.reject(new Error("No file to upload."));
  const file = item.file;
  const controller = new AbortController();
  item.controller = controller;
  item.entry = {
    ...item.entry,
    status: "uploading",
    error: null,
    upload: null,
    progress: { loaded: 0, total: file.size, fraction: 0 },
  };
  emit();
  const done = getApiClient()
    .uploadVideo(file, {
      signal: controller.signal,
      onProgress: (progress) => {
        if (!controller.signal.aborted) update(key, { progress });
      },
    })
    .then((upload) => {
      if (uploads.get(key)?.controller === controller) {
        uploads.get(key)!.controller = null;
        update(key, { status: "done", upload });
        writeSession(key, upload);
      }
      return upload;
    })
    .catch((error: unknown) => {
      if (uploads.get(key)?.controller === controller) {
        uploads.get(key)!.controller = null;
        if (isAbort(error)) {
          update(key, { status: "cancelled", progress: null });
        } else {
          update(key, {
            status: "failed",
            progress: null,
            error:
              error instanceof ApiRequestError
                ? error.error.message
                : FAILED_MESSAGE,
          });
        }
      }
      throw error;
    });
  // Nobody may be waiting; don't report the rejection as unhandled.
  done.catch(() => {});
  item.done = done;
  return done;
}

/** Start uploading `file`; returns the key to read it by. */
export function startUpload(file: File): string {
  const key = randomKey();
  uploads.set(key, {
    entry: {
      key,
      filename: file.name,
      size: file.size,
      status: "uploading",
      progress: null,
      upload: null,
      error: null,
    },
    file,
    controller: null,
    done: null,
  });
  void run(key).catch(() => {});
  return key;
}

/** Try a failed or cancelled upload again with the same file. */
export function retryUpload(key: string): void {
  const item = uploads.get(key);
  if (!item?.file || item.entry.status === "uploading") return;
  void run(key).catch(() => {});
}

/** Stop an upload that is still running (it ends up `cancelled`). */
export function cancelUpload(key: string): void {
  uploads.get(key)?.controller?.abort();
}

/** Cancel the upload if it's running and forget it. */
export function removeUpload(key: string): void {
  const item = uploads.get(key);
  if (!item) return;
  item.controller?.abort();
  uploads.delete(key);
  writeSession(key, null);
  emit();
}

/** The upload with `key`: from this page's memory, or a finished one from sessionStorage. */
export function getUpload(key: string): UploadEntry | null {
  const item = uploads.get(key);
  if (item) return item.entry;
  const saved = readSession()[key];
  if (
    !saved ||
    typeof saved !== "object" ||
    Array.isArray(saved) ||
    typeof saved.upload_id !== "string" ||
    saved.upload_id === "" ||
    typeof saved.filename !== "string" ||
    typeof saved.size_bytes !== "number" ||
    !Number.isFinite(saved.size_bytes)
  ) {
    return null;
  }
  uploads.set(key, {
    entry: {
      key,
      filename: saved.filename,
      size: saved.size_bytes,
      status: "done",
      progress: null,
      upload: saved,
      error: null,
    },
    file: null,
    controller: null,
    done: Promise.resolve(saved),
  });
  return uploads.get(key)!.entry;
}

/** Whether the upload can be tried again (the file is still in memory). */
export function canRetryUpload(key: string): boolean {
  return Boolean(uploads.get(key)?.file);
}

/**
 * The server's upload once it finishes. Rejects if it fails or is cancelled, or right away when
 * the store has no such upload.
 */
export function waitForUpload(key: string): Promise<VideoUpload> {
  const entry = getUpload(key);
  const item = uploads.get(key);
  if (!entry || !item) return Promise.reject(new Error("Upload not found."));
  if (entry.status === "done" && entry.upload) {
    return Promise.resolve(entry.upload);
  }
  if (entry.status === "uploading" && item.done) return item.done;
  return Promise.reject(
    new Error(
      entry.error ??
        (entry.status === "cancelled" ? CANCELLED_MESSAGE : FAILED_MESSAGE),
    ),
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The upload with `key`, re-rendering as it progresses; null when there is none. */
export function useUpload(key: string | null): UploadEntry | null {
  // `getUpload` restores a finished upload from sessionStorage on first read; after that it
  // returns the same entry object until the upload changes, as useSyncExternalStore needs.
  return useSyncExternalStore(
    subscribe,
    () => (key ? getUpload(key) : null),
    () => null,
  );
}

/** Forget every upload (tests). */
export function resetUploadStore(): void {
  for (const item of uploads.values()) item.controller?.abort();
  uploads.clear();
  try {
    globalThis.sessionStorage?.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
  emit();
}
