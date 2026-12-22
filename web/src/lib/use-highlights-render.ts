"use client";

// One highlights video render followed until it's done or failed (#352): started or picked up by
// the highlights dialog, but owned by whoever calls this hook. The results page holds it, so
// closing the dialog doesn't stop the polling: the toolbar keeps showing the render, and opening
// the dialog again shows the same render instead of starting over. Without a holder the dialog
// keeps its own, which stops when the dialog closes.
//
// Next keeps a page it leaves mounted but hidden (`cacheComponents`), so going to the clip editor
// and back runs this hook's effect cleanup and then its effect again, with its state kept. The
// cleanup stops the polling; the effect picks the cut-off render up again, so the toolbar never
// sits on "rendering" after the video is done (#352).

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
  /**
   * `request`: what the failed render was asked for, so Try again asks for it once more;
   * `highlightsId`: the render's ID when it is known, so a failed first status call can still
   * recover that request from the render record.
   */
  | {
      phase: "failed";
      message: string;
      request: CreateHighlightsRequest | null;
      highlightsId: string | null;
    };

export interface HighlightsRenderControl {
  render: HighlightsRender;
  /** A render is on its way (asked for, queued or running). Read at call time, not render time. */
  isBusy: () => boolean;
  /**
   * Start or pick up a render with `first`, then poll it until it's done or failed. `request`
   * is what it was asked for, kept for Try again and Adjust the moments. `highlightsId`: the
   * render's ID when the caller already knows it (picking one up), so it's never lost if the
   * holder hides before `first` answers. Ignored while busy.
   */
  follow: (
    first: () => Promise<HighlightsVideo>,
    request: CreateHighlightsRequest | null,
    highlightsId?: string | null,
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

/** A render whose polling was cut off: its ID once the server gave one, and what it was asked. */
interface CutOff {
  highlightsId: string | null;
  request: CreateHighlightsRequest | null;
}

export function useHighlightsRender(): HighlightsRenderControl {
  const [render, setRender] = useState<HighlightsRender>({ phase: "idle" });
  const running = useRef(false);
  const alive = useRef(true);
  // Bumped whenever polling stops, so a loop that was cut off never runs on beside a new one.
  const generation = useRef(0);
  // The render being followed, while it's on its way, and the one cut off when the holder hid.
  const inFlight = useRef<CutOff | null>(null);
  const cutOff = useRef<CutOff | null>(null);
  const [polls] = useState(createPollWaiter);

  const follow = useCallback(
    (
      first: () => Promise<HighlightsVideo>,
      request: CreateHighlightsRequest | null,
      highlightsId: string | null = null,
    ) => {
      if (running.current) return;
      running.current = true;
      const mine = ++generation.current;
      inFlight.current = { highlightsId, request };
      setRender({ phase: "starting", request });
      const client = getApiClient();
      const stopped = () => !alive.current || generation.current !== mine;
      void (async () => {
        let effectiveRequest = request;
        let knownId = highlightsId;
        try {
          let current = await first();
          knownId = current.highlights_id;
          // A render picked up by ID has no request yet: its record tells what it was asked
          // for, so a later failure (or Try again) never falls back to the picker's defaults.
          effectiveRequest ??= requestOf(current);
          while (
            !stopped() &&
            current.state !== "done" &&
            current.state !== "failed"
          ) {
            inFlight.current = {
              highlightsId: current.highlights_id,
              request: effectiveRequest,
            };
            setRender({
              phase: "following",
              video: current,
              request: effectiveRequest,
            });
            await polls.wait(POLL_INTERVAL_MS);
            if (stopped()) return;
            current = await client.getHighlights(current.highlights_id);
          }
          if (stopped()) return;
          inFlight.current = null;
          knownId = current.highlights_id;
          if (current.state === "failed") {
            setRender({
              phase: "failed",
              message:
                current.error?.message ??
                "Rendering the highlights video failed.",
              request: effectiveRequest ?? requestOf(current),
              highlightsId: knownId,
            });
            return;
          }
          setRender({
            phase: "following",
            video: current,
            request: effectiveRequest,
          });
        } catch (error) {
          if (stopped()) return;
          inFlight.current = null;
          const message =
            error instanceof ApiRequestError
              ? error.error.message
              : SERVER_UNREACHABLE_MESSAGE;
          setRender({
            phase: "failed",
            message,
            request: effectiveRequest,
            highlightsId: knownId,
          });
        } finally {
          if (generation.current === mine) running.current = false;
        }
      })();
    },
    [polls],
  );

  // Hiding or unmounting the holder stops the polling and cancels the pending wait, remembering
  // a render that was still on its way. Showing it again (back from the editor, or StrictMode's
  // remount in development) follows that render on from where it was, by its ID, which is kept
  // from the start, so StrictMode's second run (`next dev`, the demo script) picks it up again
  // too. One cut off before the server answered has no ID yet: it's asked for again, and the
  // server hands back the same render for the same request (contract § 7.1), so nothing renders
  // twice. With neither (never the case today), the state goes back to idle, as on a fresh page.
  useEffect(() => {
    alive.current = true;
    const resume = cutOff.current;
    cutOff.current = null;
    if (resume !== null) {
      const { highlightsId, request } = resume;
      if (highlightsId !== null) {
        follow(
          () => getApiClient().getHighlights(highlightsId),
          request,
          highlightsId,
        );
      } else if (request !== null) {
        follow(
          async () =>
            (await getApiClient().createHighlights(request)).highlights,
          request,
        );
      } else {
        setRender({ phase: "idle" });
      }
    }
    return () => {
      alive.current = false;
      if (running.current) cutOff.current = inFlight.current;
      inFlight.current = null;
      running.current = false;
      generation.current += 1;
      polls.cancelAll();
    };
  }, [polls, follow]);

  const isBusy = useCallback(() => running.current, []);

  return { render, isBusy, follow };
}
