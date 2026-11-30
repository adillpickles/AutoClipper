"use client";

// What the timeline's player needs to choose its source (#309): who runs the jobs (the browser
// mock, a `--jobs mock` server or the real pipeline, from `GET /health`), the job's Twitch video
// ID (from `GET /jobs/{id}`), and whether the browser is online. Nothing third-party is touched
// here; `player-source.ts` decides from these answers.

import { useEffect, useState, useSyncExternalStore } from "react";

import { getApiClient, isMockMode } from "@/lib/api/client";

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

export interface VodSource {
  runner: Runner;
  videoId: string | null;
  videoIdPending: boolean;
  online: boolean;
}

export function useVodSource(jobId: string): VodSource {
  const [runner, setRunner] = useState<Runner>("pending");
  const [lookup, setLookup] = useState<{
    jobId: string;
    videoId: string | null;
  } | null>(null);
  const online = useOnline();

  useEffect(() => {
    let cancelled = false;
    if (isMockMode()) {
      // Set after mount, not while rendering: the mode never changes while the page is open.
      queueMicrotask(() => {
        if (!cancelled) setRunner("browser-mock");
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
  }, []);

  useEffect(() => {
    if (runner !== "pipeline") return;
    let cancelled = false;
    getApiClient()
      .getJob(jobId)
      .then((job) => {
        if (!cancelled) setLookup({ jobId, videoId: job.video_id || null });
      })
      .catch(() => {
        if (!cancelled) setLookup({ jobId, videoId: null });
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, runner]);

  const current = lookup?.jobId === jobId ? lookup : null;
  return {
    runner,
    videoId: current?.videoId ?? null,
    videoIdPending: runner === "pipeline" && current === null,
    online,
  };
}
