"use client";

// The floating label over the scrub track (#189): the VOD time under the playhead, the moment
// there (if any) and, when a preview file covers that time, a frame from it.
//
// One muted <video> stays mounted for as long as the timeline is on screen (hidden while the label
// is), so hovering again reuses the loaded file instead of fetching it anew. Its source changes only
// when a different preview file is needed, and it is unloaded on unmount. Seeks are throttled to
// one in flight and at most one per `SEEK_INTERVAL_MS`, so scrubbing never queues up seeks.
//
// The label floats above the track, but never past the top of the timeline card (`boundsRef`),
// or of `topRef` when that's lower (the ruler, so the legend above it stays readable): where
// there's too little room above the track it is clamped to that edge and moved beside the
// playhead (`popoverPosition`), so it never covers the controls or the legend above it.
// It is also clamped between the card's left and right edges at every width. The placement is
// chosen from the tallest the label can get (a hidden copy with a frame, a two-line moment title
// and a hint), so it doesn't jump between above and beside while scrubbing on and off a moment.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { popoverPosition } from "./geometry";

import type { PreviewSource } from "./use-preview-media";

export const SEEK_INTERVAL_MS = 120;

/** Width and text styles shared by the label and its hidden tallest-size copy. */
const LABEL_BOX =
  "w-40 flex-col overflow-hidden rounded-card border border-border-strong text-sm sm:w-48";

/** The longest hint the timeline shows, for the tallest-size copy. */
const LONGEST_HINT = "Press Enter to open";

function LabelLines({
  timeLabel,
  momentLabel,
  hint,
}: {
  timeLabel: string;
  momentLabel: ReactNode;
  hint: string | null;
}) {
  return (
    <div className="flex flex-col gap-0.5 px-2 py-1.5">
      <span className="font-mono font-semibold text-ink-primary tabular-nums">
        {timeLabel}
      </span>
      {momentLabel && (
        <span className="line-clamp-2 font-medium text-ink-primary">
          {momentLabel}
        </span>
      )}
      {hint && <span className="text-ink-tertiary">{hint}</span>}
    </div>
  );
}

/** Release a media element's file: removing `src` alone keeps the old file loaded. */
export function unloadVideo(video: HTMLVideoElement): void {
  try {
    video.pause();
    video.removeAttribute("src");
    video.load();
  } catch {
    // jsdom and some browsers don't implement every media method; nothing else to free.
  }
}

export function ScrubPreview({
  visible,
  leftPct,
  align,
  timeLabel,
  momentLabel,
  hint,
  source,
  timeS,
  onSourceError,
  boundsRef,
  topRef,
  reserveFrame = false,
}: {
  /** Whether the label is shown; the video element stays mounted either way. */
  visible: boolean;
  leftPct: number;
  align: "start" | "center" | "end";
  timeLabel: string;
  momentLabel: string | null;
  hint: string | null;
  /** Preview covering `timeS`, or `null` for the text-only label. */
  source: PreviewSource | null;
  timeS: number;
  onSourceError: (url: string) => void;
  /** The box the label must stay inside (the timeline card); unset, it just floats above. */
  boundsRef?: RefObject<HTMLElement | null>;
  /** The label never goes above this element's top either (the ruler, under the legend). */
  topRef?: RefObject<HTMLElement | null>;
  /**
   * Whether a frame may appear anywhere on the timeline: the tallest-size copy then includes
   * one, so the placement stays the same where a frame shows and where it doesn't.
   */
  reserveFrame?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const sizerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingRef = useRef<number | null>(null);
  const lastSeekRef = useRef(Number.NEGATIVE_INFINITY);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The file the mounted video holds; it only changes when another preview is needed.
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  if (source && source.url !== videoUrl) {
    setVideoUrl(source.url);
  }

  const showFrame = visible && source !== null && source.url === videoUrl;
  const offset = showFrame ? Math.max(0, timeS - source.startS) : null;

  function flush() {
    const video = videoRef.current;
    const target = pendingRef.current;
    if (!video || target === null) return;
    if (video.readyState < 1 || video.seeking) return;
    const wait = SEEK_INTERVAL_MS - (Date.now() - lastSeekRef.current);
    if (wait > 0) {
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(flush, wait);
      return;
    }
    pendingRef.current = null;
    if (Math.abs(video.currentTime - target) < 0.05) return;
    lastSeekRef.current = Date.now();
    video.currentTime = target;
  }

  // The effect owns `src` (not JSX), so setting it and unloading stay paired: on a file change,
  // on unmount, and through React's dev-mode mount, cleanup and mount again.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || videoUrl === null) return;
    video.src = videoUrl;
    return () => unloadVideo(video);
  }, [videoUrl]);

  useEffect(() => {
    if (offset === null) return;
    pendingRef.current = offset;
    flush();
    // `flush` reads refs only; re-running on `offset` is the throttle's input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offset, videoUrl]);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  // Runs after every render: the label's size changes with the frame and the moment text, and
  // the card's with the screen width. Written straight to the element so measuring never costs
  // another render; once placed, `left` is in pixels and the `align` class no longer applies.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const track = root?.offsetParent;
    const bounds = boundsRef?.current;
    if (!root || !visible || !bounds || !(track instanceof HTMLElement)) return;
    const box = bounds.getBoundingClientRect();
    const floor = topRef?.current?.getBoundingClientRect().top ?? box.top;
    const { topPx, leftPx, placement } = popoverPosition({
      track: track.getBoundingClientRect(),
      bounds: {
        left: box.left,
        right: box.right,
        top: Math.max(box.top, floor),
      },
      width: root.offsetWidth,
      height: Math.max(root.offsetHeight, sizerRef.current?.offsetHeight ?? 0),
      cursorPct: leftPct,
    });
    root.style.top = `${topPx}px`;
    root.style.bottom = "auto";
    root.style.marginBottom = "0px";
    root.style.left = `${leftPx}px`;
    root.style.translate = "none";
    root.dataset.placement = placement;
  });

  const translate =
    align === "start"
      ? "translate-x-0"
      : align === "end"
        ? "-translate-x-full"
        : "-translate-x-1/2";

  return (
    <>
      {/* The tallest this label can get, never shown: its height decides the placement. */}
      {boundsRef && (
        <div
          ref={sizerRef}
          aria-hidden="true"
          data-testid="scrub-preview-sizer"
          className={`pointer-events-none invisible absolute top-0 left-0 flex ${LABEL_BOX}`}
        >
          {reserveFrame && <div className="aspect-video w-full" />}
          <LabelLines
            timeLabel={timeLabel}
            momentLabel={
              <>
                M<br />M
              </>
            }
            hint={LONGEST_HINT}
          />
        </div>
      )}
      <div
        ref={rootRef}
        data-testid="scrub-preview"
        data-visible={visible ? "true" : "false"}
        aria-hidden="true"
        style={{ left: `${leftPct}%` }}
        className={`pointer-events-none absolute bottom-full z-30 mb-2 ${LABEL_BOX} bg-surface-elevated ${translate} ${
          visible ? "flex" : "hidden"
        }`}
      >
        {videoUrl && (
          <video
            ref={videoRef}
            data-testid="scrub-frame"
            data-showing={showFrame ? "true" : "false"}
            muted
            playsInline
            preload="auto"
            disablePictureInPicture
            onLoadedMetadata={flush}
            onSeeked={flush}
            onError={() => onSourceError(videoUrl)}
            className={`aspect-video w-full bg-surface-media object-cover ${
              showFrame ? "block" : "hidden"
            }`}
          />
        )}
        <LabelLines
          timeLabel={timeLabel}
          momentLabel={momentLabel}
          hint={hint}
        />
      </div>
    </>
  );
}
