"use client";

// The clip timeline's data (#272, contract § 6.8): waveform, chat and filmstrip over a span,
// polled while the filmstrip is `preparing` (after 0.5 s, 1 s, then every 2 s, #356) and retried with backoff on network errors.

import { useEffect, useState } from "react";

import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
} from "@/lib/api/client";
import type { ClipTimeline } from "@/lib/api/types";
import { preparingPollDelay, schedulePoll } from "@/lib/poll";

import type { Span } from "./geometry";

const FIRST_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 10_000;
const GIVE_UP_AFTER_MS = 60_000;

export type TimelineData =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; timeline: ClipTimeline }
  | { status: "failed"; message: string };

/**
 * What to ask for: a span (the trim handles' reach), `"default"` (the server's span around the
 * clip, when the reach isn't known), or null to wait.
 */
export type TimelineRequest = Span | "default" | null;

function requestKey(request: TimelineRequest): string | null {
  if (request === null) return null;
  if (request === "default") return "default";
  return `${request.startS}|${request.endS}`;
}

export function useClipTimeline(
  jobId: string,
  candidateId: string,
  request: TimelineRequest,
): TimelineData {
  // The latest answer and the request it answered.
  const [answer, setAnswer] = useState<{
    key: string;
    data: TimelineData;
  } | null>(null);
  const key = requestKey(request);

  useEffect(() => {
    if (key === null) return;
    const asked = key;
    let cancelled = false;
    let timer: (() => void) | undefined;
    let failingSince: number | null = null;
    let backoff = FIRST_BACKOFF_MS;
    let preparingPolls = 0;
    const client = getApiClient();
    const params =
      asked === "default"
        ? undefined
        : (() => {
            const [start, end] = asked.split("|").map(Number);
            return { start_s: start, end_s: end };
          })();
    async function poll() {
      try {
        const timeline = await client.getClipTimeline(
          jobId,
          candidateId,
          params,
        );
        if (cancelled) return;
        failingSince = null;
        backoff = FIRST_BACKOFF_MS;
        setAnswer({ key: asked, data: { status: "ready", timeline } });
        if (timeline.filmstrip.status === "preparing") {
          timer = schedulePoll(
            poll,
            preparingPollDelay(preparingPolls++, POLL_INTERVAL_MS),
          );
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiRequestError) {
          setAnswer({
            key: asked,
            data: { status: "failed", message: error.error.message },
          });
          return;
        }
        failingSince ??= Date.now();
        if (Date.now() - failingSince > GIVE_UP_AFTER_MS) {
          setAnswer({
            key: asked,
            data: {
              status: "failed",
              message: "Can't reach the server to load the timeline.",
            },
          });
          return;
        }
        timer = schedulePoll(poll, backoff, { backoff: true });
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }

    void poll();
    return () => {
      cancelled = true;
      timer?.();
    };
  }, [jobId, candidateId, key]);

  if (key === null) return { status: "idle" };
  if (answer === null) return { status: "loading" };
  // A new span keeps the old lanes until its answer arrives.
  if (answer.key !== key && answer.data.status !== "ready") {
    return { status: "loading" };
  }
  return answer.data;
}
