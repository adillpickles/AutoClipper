"use client";

// One highlights video render followed until it's done or failed (#352): started or picked up by
// the highlights dialog, but owned by whoever calls this hook. The results page holds it, so
// closing the dialog doesn't stop the polling: the toolbar keeps showing the render, and opening
// the dialog again shows the same render instead of starting over. Without a holder the dialog
// keeps its own, which stops when the dialog closes.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import {
  CAPTION_STYLES,
  type CaptionStyle,
  type CreateHighlightsRequest,
  type HighlightsVideo,
} from "@/lib/api/types";
import { createPollWaiter } from "@/lib/poll";

export type HighlightsRender =
  | { phase: "idle" }
  /** Asked for; the server hasn't answered yet. */
  | { phase: "starting"; request: CreateHighlightsRequest | null }
  /** Queued, running or done (`video.state`). */
  | {
      phase: "following";
      video: HighlightsVideo;
      request: CreateHighlightsRequest | null;
    }
  /** `request`: what the failed render was asked for, so Try again asks for it once more. */
  | {
      phase: "failed";
      message: string;
      request: CreateHighlightsRequest | null;
    };

export interface HighlightsRenderControl {
  render: HighlightsRender;
  /** A render is on its way (asked for, queued or running). Read at call time, not render time. */
  isBusy: () => boolean;
  /**
   * Start or pick up a render with `first`, then poll it until it's done or failed. `request`
   * is what it was asked for, kept for Try again and Adjust the moments. Ignored while busy.
   */
  follow: (
    first: () => Promise<HighlightsVideo>,
    request: CreateHighlightsRequest | null,
  ) => void;
}

function isCaptionStyle(
  style: string | null | undefined,
): style is CaptionStyle {
  return CAPTION_STYLES.some((known) => known === style);
}

/** What `video` was asked for, to ask for it again (Try again) or adjust it. */
export function requestOf(video: HighlightsVideo): CreateHighlightsRequest {
  return {
    job_id: video.job_id,
    segments: video.segments.map(({ candidate_id, start_s, end_s }) => ({
      candidate_id,
      start_s,
      end_s,
    })),
    order: video.order,
    captions: video.captions,
    // A style this client doesn't know is left to the server's default.
    ...(video.captions && isCaptionStyle(video.caption_style)
      ? { caption_style: video.caption_style }
      : {}),
    ...(video.captions && video.caption_options
      ? { caption_options: video.caption_options }
      : {}),
  };
}

export function useHighlightsRender(): HighlightsRenderControl {
  const [render, setRender] = useState<HighlightsRender>({ phase: "idle" });
  const running = useRef(false);
  const alive = useRef(true);
  const [polls] = useState(createPollWaiter);

  // Unmounting the holder cancels the pending wait, so no further poll runs. Set again on
  // mount, as StrictMode unmounts and remounts once in development.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      running.current = false;
      polls.cancelAll();
    };
  }, [polls]);

  const follow = useCallback(
    (
      first: () => Promise<HighlightsVideo>,
      request: CreateHighlightsRequest | null,
    ) => {
      if (running.current) return;
      running.current = true;
      setRender({ phase: "starting", request });
      const client = getApiClient();
      const stopped = () => !alive.current || !running.current;
      void (async () => {
        try {
          let current = await first();
          while (
            !stopped() &&
            current.state !== "done" &&
            current.state !== "failed"
          ) {
            setRender({ phase: "following", video: current, request });
            await polls.wait(POLL_INTERVAL_MS);
            if (stopped()) return;
            current = await client.getHighlights(current.highlights_id);
          }
          if (stopped()) return;
          if (current.state === "failed") {
            setRender({
              phase: "failed",
              message:
                current.error?.message ??
                "Rendering the highlights video failed.",
              request: request ?? requestOf(current),
            });
            return;
          }
          setRender({ phase: "following", video: current, request });
        } catch (error) {
          if (stopped()) return;
          const message =
            error instanceof ApiRequestError
              ? error.error.message
              : SERVER_UNREACHABLE_MESSAGE;
          setRender({ phase: "failed", message, request });
        } finally {
          running.current = false;
        }
      })();
    },
    [polls],
  );

  const isBusy = useCallback(() => running.current, []);

  return { render, isBusy, follow };
}
