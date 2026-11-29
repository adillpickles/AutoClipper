"use client";

// The results screen's vertical clips (#30, #187): request the top 10 exports once the result is
// in, then poll each until it finishes.
//
// The server already queued these exports when the analysis finished (§ 6.1a), so the default
// request must match that one field for field: the server then returns its queued, running or
// finished render instead of a new one (§ 6.1, #186). It follows the job's options (#268): the
// candidate's own start/end, the job's layout (else center crop), captions unless the job
// turned them off and when `/health` says the server can caption, and the job's caption style
// (`automaticExportRequest`). Export IDs are also remembered per job, so coming back shows the
// same clips.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
} from "@/lib/api/client";
import type {
  AnalysisResult,
  Candidate,
  Export,
  ExportAvailability,
  JobOptions,
  Layout,
} from "@/lib/api/types";
import {
  automaticLayout,
  automaticLook,
  type AutomaticOutputs,
} from "@/lib/automatic-outputs";
import { sameClipExport, type ClipExport } from "@/lib/clip-export";
import {
  rememberExport,
  rememberedExport,
  rememberedTrim,
} from "@/lib/job-state";
import { createPollWaiter } from "@/lib/poll";
import { TOP_CLIPS } from "@/lib/top-clips";

// Back off on network errors (2, 4, 8 s, capped at 10 s) and give up after about a minute (§ 9.1).
const FIRST_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 10_000;
const GIVE_UP_AFTER_MS = 60_000;
const HEALTH_TIMEOUT_MS = 3000;

const KNOWN_LAYOUTS: readonly Layout[] = [
  "center_crop",
  "configured_region",
  "stacked",
  "fit",
  "screenshare",
];

function isKnownLayout(value: string): value is Layout {
  return (KNOWN_LAYOUTS as readonly string[]).includes(value);
}

export type CaptionsStatus =
  "checking" | "available" | "unavailable" | "unknown";

export type CaptionsFallback = "none" | "retrying" | "done";

export interface ClipExports {
  clips: Record<string, ClipExport>;
  exportBounds: Record<string, ExportAvailability>;
  captionsStatus: CaptionsStatus;
  captionsFallback: CaptionsFallback;
  /**
   * What the job renders automatically (§ 6.1a), once `/health` has answered (or timed out):
   * the highlights dialog starts from the same captions and style, and finds the video.
   */
  automatic: AutomaticOutputs | null;
  /** Render this moment again from scratch (a failed clip's "Try again"). */
  retry: (candidate: Candidate) => void;
  /** Start rendering a moment beyond the top 10 if it isn't already (opened from the timeline). */
  ensure: (candidate: Candidate) => void;
}

export function useClipExports(
  jobId: string,
  result: AnalysisResult | null,
  jobOptions?: JobOptions,
): ClipExports {
  const [clips, setClips] = useState<Record<string, ClipExport>>({});
  const [exportBounds, setExportBounds] = useState<
    Record<string, ExportAvailability>
  >({});
  const [captionsStatus, setCaptionsStatus] =
    useState<CaptionsStatus>("checking");
  const [captionsFallback, setCaptionsFallback] =
    useState<CaptionsFallback>("none");
  const [automatic, setAutomatic] = useState<AutomaticOutputs | null>(null);
  // Only what the automatic renders read, so a job polled again with the same options doesn't
  // ask for the clips again.
  const layout = jobOptions?.layout ?? null;
  const captions = jobOptions?.captions ?? null;
  const captionStyle = jobOptions?.caption_style ?? null;
  const highlights = jobOptions?.outputs?.highlights ?? false;
  // Lets Retry and the timeline run the same flow as the automatic requests.
  const renderRef = useRef<
    ((candidate: Candidate, fresh: boolean) => Promise<void>) | null
  >(null);
  const clipsRef = useRef(clips);
  useEffect(() => {
    clipsRef.current = clips;
  }, [clips]);

  useEffect(() => {
    if (!result) return;
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const client = getApiClient();
    const set = (candidateId: string, clip: ClipExport) => {
      if (cancelled) return;
      // A poll that brings back the same export changes nothing, so nothing re-renders.
      setClips((current) =>
        sameClipExport(current[candidateId], clip)
          ? current
          : { ...current, [candidateId]: clip },
      );
    };
    const polls = createPollWaiter();

    // Check `/health` once (bounded by a timeout so a hung health endpoint never blocks
    // automatic exports) so servers without captioning export cleanly without captions, and a
    // caption style the server no longer lists falls back as the server's own renders do.
    let serverCaptionsAvailable = true;
    // `null`: `/health` didn't answer, so the job's style is trusted (the server checked it).
    let serverCaptionStyles: readonly string[] | null | undefined = null;
    let healthUnknown = false;
    const options = { layout, captions, caption_style: captionStyle };
    const healthReady = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (!cancelled) {
          setAutomatic({
            ...automaticLook(
              options,
              serverCaptionsAvailable,
              serverCaptionStyles,
            ),
            highlights,
          });
        }
        resolve();
      };
      const timeout = setTimeout(() => {
        healthUnknown = true;
        if (!cancelled) setCaptionsStatus("unknown");
        done();
      }, HEALTH_TIMEOUT_MS);
      timers.push(timeout);
      client
        .getHealth()
        .then((health) => {
          if (settled || cancelled) return;
          if (typeof health.captions_available !== "boolean") {
            healthUnknown = true;
            setCaptionsStatus("unknown");
            done();
            return;
          }
          const available = health.captions_available;
          serverCaptionsAvailable = available;
          serverCaptionStyles = health.caption_styles;
          setCaptionsStatus(available ? "available" : "unavailable");
          done();
        })
        .catch(() => {
          if (settled || cancelled) return;
          healthUnknown = true;
          setCaptionsStatus("unknown");
          done();
        });
    });

    async function start(
      candidate: Candidate,
      fresh: boolean,
      fallbackFrom: Export | null = null,
    ): Promise<Export | null> {
      await healthReady;
      if (cancelled) return null;
      const look = automaticLook(
        options,
        serverCaptionsAvailable,
        serverCaptionStyles,
      );
      const useCaptions = fallbackFrom ? false : look.captions;
      let retrySource = fallbackFrom;
      const known =
        fresh || retrySource
          ? null
          : rememberedExport(jobId, candidate.candidate_id);
      if (known) {
        try {
          const existing = await client.getExport(known);
          if (
            !useCaptions &&
            existing.state === "failed" &&
            existing.captions &&
            existing.error?.code === "captioning_failed"
          ) {
            retrySource = existing;
          } else {
            return existing;
          }
        } catch (error) {
          if (!(error instanceof ApiRequestError && error.status === 404))
            throw error;
          // The server forgot it (e.g. a restart): render it again.
        }
      }
      const media = await client.getCandidateMedia(
        jobId,
        candidate.candidate_id,
      );
      if (cancelled) return null;
      const availability = media.export;
      setExportBounds((current) => ({
        ...current,
        [candidate.candidate_id]: availability,
      }));
      if (availability.status !== "available") {
        set(candidate.candidate_id, {
          kind: "unavailable",
          message: availability.message ?? "This clip can't be exported.",
        });
        return null;
      }
      // The job's layout, as the server's automatic export of this clip has it (§ 6.1a).
      const layout =
        retrySource &&
        isKnownLayout(retrySource.layout) &&
        availability.layouts.includes(retrySource.layout)
          ? retrySource.layout
          : automaticLayout(options, availability.layouts);
      if (!layout) {
        set(candidate.candidate_id, {
          kind: "unavailable",
          message:
            "The server can't render a vertical layout for this clip right now.",
        });
        return null;
      }
      const savedTrim = rememberedTrim(jobId, candidate.candidate_id);
      const usableSaved =
        savedTrim &&
        (availability.min_start_s === null ||
          savedTrim.start_s >= availability.min_start_s) &&
        (availability.max_end_s === null ||
          savedTrim.end_s <= availability.max_end_s)
          ? savedTrim
          : null;
      const startS = retrySource
        ? retrySource.start_s
        : (usableSaved?.start_s ?? candidate.start_s);
      const endS = retrySource
        ? retrySource.end_s
        : (usableSaved?.end_s ?? candidate.end_s);
      if (
        availability.max_duration_s !== null &&
        endS - startS > availability.max_duration_s
      ) {
        set(candidate.candidate_id, {
          kind: "unavailable",
          message: `This moment is longer than ${availability.max_duration_s} seconds. Shorten it in the editor to export it.`,
        });
        return null;
      }
      const captioned = retrySource ? false : useCaptions;
      const { export: created } = await client.createExport({
        job_id: jobId,
        candidate_id: candidate.candidate_id,
        start_s: startS,
        end_s: endS,
        layout,
        captions: captioned,
        ...(captioned && look.caption_style
          ? { caption_style: look.caption_style }
          : {}),
      });
      rememberExport(jobId, candidate.candidate_id, created.export_id);
      return created;
    }

    async function render(candidate: Candidate, fresh: boolean) {
      let failingSince: number | null = null;
      let backoff = FIRST_BACKOFF_MS;
      let current: Export | null = null;
      let forceFresh = fresh;
      let fallbackFrom: Export | null = null;
      let retriedWithoutCaptions = false;
      while (!cancelled) {
        try {
          current =
            current === null
              ? await start(candidate, forceFresh, fallbackFrom)
              : await client.getExport(current.export_id);
          if (current === null) return;
          failingSince = null;
          backoff = FIRST_BACKOFF_MS;
          if (
            current.state === "failed" &&
            current.captions &&
            !retriedWithoutCaptions &&
            (current.error?.code === "captioning_failed" ||
              (healthUnknown && current.error?.code === "render_failed"))
          ) {
            retriedWithoutCaptions = true;
            fallbackFrom = current;
            forceFresh = true;
            if (!cancelled) {
              setCaptionsFallback((prev) =>
                prev === "done" ? "done" : "retrying",
              );
            }
            current = null;
            continue;
          }
          if (
            retriedWithoutCaptions &&
            !current.captions &&
            current.state === "done" &&
            !cancelled
          ) {
            setCaptionsFallback("done");
          }
          const url = current.download_url
            ? client.resolveUrl(current.download_url)
            : null;
          set(candidate.candidate_id, { kind: "export", export: current, url });
          if (current.state === "done" || current.state === "failed") return;
          await polls.wait(POLL_INTERVAL_MS);
        } catch (error) {
          if (cancelled) return;
          if (error instanceof ApiRequestError) {
            set(candidate.candidate_id, {
              kind: "error",
              message: error.error.message,
            });
            return;
          }
          // Network trouble: back off (§ 9.1), and offer a retry after about a minute.
          failingSince ??= Date.now();
          if (Date.now() - failingSince > GIVE_UP_AFTER_MS) {
            set(candidate.candidate_id, {
              kind: "error",
              message: "Can't reach the server to render this clip.",
            });
            return;
          }
          await polls.wait(backoff, { backoff: true });
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        }
      }
    }

    renderRef.current = render;
    for (const candidate of result.candidates.slice(0, TOP_CLIPS))
      void render(candidate, false);
    return () => {
      cancelled = true;
      renderRef.current = null;
      timers.forEach(clearTimeout);
      polls.cancelAll();
    };
  }, [result, jobId, layout, captions, captionStyle, highlights]);

  const retry = useCallback((candidate: Candidate) => {
    setClips((current) => ({
      ...current,
      [candidate.candidate_id]: { kind: "pending" },
    }));
    void renderRef.current?.(candidate, true);
  }, []);

  const ensure = useCallback((candidate: Candidate) => {
    // The top 10 are requested automatically; only moments beyond them render on demand.
    if (candidate.rank <= TOP_CLIPS) return;
    if (candidate.candidate_id in clipsRef.current) return;
    clipsRef.current = {
      ...clipsRef.current,
      [candidate.candidate_id]: { kind: "pending" },
    };
    setClips((current) =>
      candidate.candidate_id in current
        ? current
        : { ...current, [candidate.candidate_id]: { kind: "pending" } },
    );
    void renderRef.current?.(candidate, false);
  }, []);

  return {
    clips,
    exportBounds,
    captionsStatus,
    captionsFallback,
    automatic,
    retry,
    ensure,
  };
}
