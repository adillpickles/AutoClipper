"use client";

// What the timeline's player needs to choose its source (#309): who runs the jobs (the browser
// mock, a `--jobs mock` server or the real pipeline, from `GET /health`), the job's video ID and
// whether it plays from a file on the server (`video_path`, or a YouTube video the analysis
// downloaded; from `GET /jobs/{id}`), and whether the
// browser is online. Nothing third-party is touched here; `player-source.ts` decides from these
// answers. `retry` asks again about whatever failed.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { getApiClient, isMockMode } from "@/lib/api/client";
import { isSampleMode } from "@/lib/api/mode";
import { isYouTubeVideoId } from "@/lib/api/vod";

import type { Runner } from "./player-source";

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

/** `navigator.onLine`, kept current; `true` where the browser can't tell. */
export function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () =>
      typeof navigator === "undefined" ? true : navigator.onLine !== false,
    () => true,
  );
}

/**
 * Whether the job was given its own video: a file on the server (`video_path`) or an upload
 * (`video_source`, contract § 3.2: an upload keeps `video_path` `null`, so a job saved by a
 * server without the field can't be told apart from a VOD the server downloads).
 */
export function hasOwnVideo(job: {
  video_path?: string | null;
  video_source?: unknown;
}): boolean {
  if ((job.video_path ?? null) !== null) return true;
  return job.video_source === "file" || job.video_source === "upload";
}

export interface VodSource {
  runner: Runner;
  videoId: string | null;
  videoIdPending: boolean;
  /** Whether the job was given its own video (`hasOwnVideo`); `false` until known. */
  localFile: boolean;
  online: boolean;
  /** Ask again about whatever failed (the health check, the job lookup). */
  retry: () => void;
}

export function useVodSource(jobId: string): VodSource {
  const [runner, setRunner] = useState<Runner>("pending");
  const [lookup, setLookup] = useState<{
    jobId: string;
    videoId: string | null;
    localFile: boolean;
    failed: boolean;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const online = useOnline();

  useEffect(() => {
    let cancelled = false;
    if (isMockMode()) {
      // Set after mount, not while rendering: the mode never changes while the page is open.
      queueMicrotask(() => {
        if (!cancelled) setRunner(isSampleMode() ? "sample" : "browser-mock");
      });
      return () => {
        cancelled = true;
      };
    }
    getApiClient()
      .getHealth()
      .then((health) => {
        if (!cancelled) {
          setRunner(health.job_runner === "mock" ? "server-mock" : "pipeline");
        }
      })
      .catch(() => {
        if (!cancelled) setRunner("unreachable");
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  useEffect(() => {
    if (runner !== "pipeline") return;
    let cancelled = false;
    getApiClient()
      .getJob(jobId)
      .then((job) => {
        if (!cancelled) {
          setLookup({
            jobId,
            videoId: job.video_id || null,
            // A YouTube video plays from the copy the analysis downloaded, never in Twitch's
            // player.
            localFile: hasOwnVideo(job) || isYouTubeVideoId(job.video_id),
            failed: false,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLookup({ jobId, videoId: null, localFile: false, failed: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, runner, attempt]);

  const current = lookup?.jobId === jobId ? lookup : null;
  const failedLookup = current?.failed ?? false;
  const retry = useCallback(() => {
    // Only what failed is asked again; a known runner and video ID stay.
    if (runner === "unreachable") setRunner("pending");
    if (runner === "unreachable" || failedLookup) {
      setLookup(null);
      setAttempt((n) => n + 1);
    }
  }, [runner, failedLookup]);

  return {
    runner,
    videoId: current?.videoId ?? null,
    videoIdPending: runner === "pipeline" && current === null,
    localFile: current?.localFile ?? false,
    online,
    retry,
  };
}
