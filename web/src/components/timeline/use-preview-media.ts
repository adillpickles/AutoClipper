"use client";

// Preview video sources for scrubbing frames (#189). Uses only the existing candidate-media
// endpoint (api-contract.md § 5): no thumbnail route exists, so frames come from seeking a muted
// <video> through a preview file. Requests start on the first interaction with the timeline, go
// best rank first, and stop as soon as one preview covers the whole VOD (a local or uploaded file,
// or mock mode). Otherwise each top moment's own segment gives frames around that moment.
// A `preparing` answer ends the pass: a local file being converted is shared by every moment, so
// asking the other nine would only repeat the same answer. The next pass, on a later interaction
// at least `PREVIEW_RETRY_MS` later, asks again. `answered` turns true once the server has answered
// about any moment (whatever the answer), so the timeline's player knows what it can play (#309).
//
// A YouTube video (#376) is the exception: only the copy its analysis downloaded can play it, and
// the server prepares that copy on the first request. So `preparing` isn't an answer the player
// can decide on (`answered` stays false and the player keeps loading), and the hook asks again by
// itself every `PREVIEW_RETRY_MS` until the copy is ready, with nobody touching the timeline.

import { useCallback, useEffect, useRef, useState } from "react";

import { getApiClient } from "@/lib/api/client";
import type { Candidate } from "@/lib/api/types";
import { isYouTubeVideoId } from "@/lib/api/vod";

/** Don't re-ask about a preview that was `preparing` or failed sooner than this. */
export const PREVIEW_RETRY_MS = 4000;

/** Past `PREVIEW_RETRY_MS`, so the ask a timer makes is never the one still held back. */
const POLL_SLACK_MS = 50;

/** How many consecutive `preparing` answers a YouTube copy gets before polling stops (about 5 min). */
export const MAX_PREPARING_POLLS = 75;

export interface PreviewSource {
  candidateId: string;
  url: string;
  /** VOD time at media time 0. */
  startS: number;
  /** End of usable coverage in VOD time. */
  endS: number;
}

type Status =
  | { kind: "available" }
  | { kind: "unavailable" }
  | { kind: "retry"; at: number };

/** Whether a preview covers the whole VOD (to within a second at each end). */
export function coversWholeVod(
  source: Pick<PreviewSource, "startS" | "endS">,
  durationS: number,
): boolean {
  return source.startS <= 1 && source.endS >= durationS - 1;
}

/**
 * The preview that shows `timeS`, preferring one prepared for a moment containing that time, then
 * the narrowest covering file. `null` when no preview covers it.
 */
export function previewSourceFor(
  timeS: number,
  sources: readonly PreviewSource[],
  momentId: string | null,
): PreviewSource | null {
  const covering = sources.filter((s) => timeS >= s.startS && timeS <= s.endS);
  if (covering.length === 0) return null;
  return (
    covering.find((s) => s.candidateId === momentId) ??
    [...covering].sort((a, b) => a.endS - a.startS - (b.endS - b.startS))[0]
  );
}

export function usePreviewMedia(
  jobId: string,
  candidates: readonly Candidate[],
  durationS: number,
) {
  const [sources, setSources] = useState<PreviewSource[]>([]);
  // Whether the server answered about any moment's preview yet (whatever the answer).
  const [answered, setAnswered] = useState(false);
  const statusRef = useRef<Map<string, Status>>(new Map());
  /** Files the browser couldn't load: another moment answering with one gets no source. */
  const failedUrlsRef = useRef<Set<string>>(new Set());
  const sourcesRef = useRef<PreviewSource[]>([]);
  const runningRef = useRef(false);
  /** No pass before this time (set when the server reported a preview still `preparing`). */
  const pauseUntilRef = useRef(0);
  const mountedRef = useRef(true);
  /** The next ask of a YouTube video's copy that is still being prepared. */
  const pollRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Consecutive `preparing` answers, so a copy that never becomes ready stops being polled. */
  const preparingPollsRef = useRef(0);
  const ensureRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(pollRef.current);
      pollRef.current = undefined;
    };
  }, []);

  const publish = useCallback((next: PreviewSource[]) => {
    sourcesRef.current = next;
    if (mountedRef.current) setSources(next);
  }, []);

  /** Ask for previews not yet known; safe to call on every pointer enter or focus. */
  const ensure = useCallback(async () => {
    if (runningRef.current) return;
    if (Date.now() < pauseUntilRef.current) return;
    if (sourcesRef.current.some((s) => coversWholeVod(s, durationS))) return;
    runningRef.current = true;
    const client = getApiClient();
    try {
      const ordered = [...candidates].sort((a, b) => a.rank - b.rank);
      for (const candidate of ordered) {
        if (!mountedRef.current) return;
        const status = statusRef.current.get(candidate.candidate_id);
        if (status?.kind === "available" || status?.kind === "unavailable") {
          continue;
        }
        if (status?.kind === "retry" && Date.now() < status.at) continue;
        try {
          let media;
          try {
            media = await client.getCandidateMedia(
              jobId,
              candidate.candidate_id,
            );
          } catch (error) {
            if (mountedRef.current) setAnswered(true);
            throw error;
          }
          const preview = media.preview;
          if (preview.status !== "preparing") preparingPollsRef.current = 0;
          // A YouTube video's copy still being prepared: keep waiting for it, and ask again.
          const waitForCopy =
            preview.status === "preparing" && isYouTubeVideoId(media.video_id);
          if (mountedRef.current && !waitForCopy) setAnswered(true);
          const url = preview.url ? client.resolveUrl(preview.url) : null;
          if (
            preview.status === "available" &&
            preview.kind === "video_file" &&
            url !== null &&
            !failedUrlsRef.current.has(url) &&
            preview.media_start_s !== null &&
            preview.media_end_s !== null
          ) {
            statusRef.current.set(candidate.candidate_id, {
              kind: "available",
            });
            const source: PreviewSource = {
              candidateId: candidate.candidate_id,
              url,
              startS: preview.media_start_s,
              endS: preview.media_end_s,
            };
            publish([...sourcesRef.current, source]);
            if (coversWholeVod(source, durationS)) return;
          } else if (preview.status === "preparing") {
            // Retry this one first next time; don't ask the rest about the same file now.
            pauseUntilRef.current = Date.now() + PREVIEW_RETRY_MS;
            if (waitForCopy && mountedRef.current) {
              preparingPollsRef.current += 1;
              clearTimeout(pollRef.current);
              pollRef.current = undefined;
              if (preparingPollsRef.current < MAX_PREPARING_POLLS) {
                pollRef.current = setTimeout(
                  () => void ensureRef.current(),
                  PREVIEW_RETRY_MS + POLL_SLACK_MS,
                );
              }
            }
            return;
          } else {
            statusRef.current.set(candidate.candidate_id, {
              kind: "unavailable",
            });
          }
        } catch {
          // Frames are optional: show the timeline without a frame and try again later.
          statusRef.current.set(candidate.candidate_id, {
            kind: "retry",
            at: Date.now() + PREVIEW_RETRY_MS,
          });
        }
      }
    } finally {
      runningRef.current = false;
    }
  }, [candidates, durationS, jobId, publish]);

  useEffect(() => {
    ensureRef.current = ensure;
  }, [ensure]);

  /**
   * Drop a source whose file failed to load in the browser, so the timeline shows no frame, and
   * don't take that file again from another moment (in mock mode every moment shares one).
   */
  const markFailed = useCallback(
    (url: string) => {
      failedUrlsRef.current.add(url);
      const failed = sourcesRef.current.filter((s) => s.url === url);
      for (const source of failed) {
        statusRef.current.set(source.candidateId, { kind: "unavailable" });
      }
      publish(sourcesRef.current.filter((s) => s.url !== url));
    },
    [publish],
  );

  /**
   * Forget files that failed to load and answers that said unavailable or to wait, so the next
   * `ensure` asks again ("Try again" under the timeline's player).
   */
  const retry = useCallback(() => {
    clearTimeout(pollRef.current);
    pollRef.current = undefined;
    preparingPollsRef.current = 0;
    failedUrlsRef.current.clear();
    for (const [id, status] of statusRef.current) {
      if (status.kind !== "available") statusRef.current.delete(id);
    }
    pauseUntilRef.current = 0;
  }, []);

  return { sources, answered, ensure, markFailed, retry };
}
