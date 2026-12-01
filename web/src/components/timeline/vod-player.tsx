"use client";

// The timeline's large player (#309). It plays what `playerMode` chose: the VOD in Twitch's
// embedded player, or the server's preview files (the whole VOD from a local file, an upload or
// mock mode's sample video; otherwise the video around each top moment). The timeline owns the
// current time: it calls `seek` when the playhead moves and hears back through `onTime` while the
// video plays, so the playhead and the picture never disagree.
//
// Seeks are coalesced: a drag along the timeline asks for many, the video gets at most one in
// flight (a file) or one every `TWITCH_SEEK_INTERVAL_MS` plus the last one (Twitch).

import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";

import { MEDIA_FOCUS_RING, TEXT_LINK } from "@/components/ui/button";
import { InfoIcon, PlayIcon, RefreshIcon } from "@/components/ui/icons";
import { formatTime } from "@/lib/format";

import { clamp } from "./geometry";
import type { PlayerMode, TwitchStatus } from "./player-source";
import {
  loadTwitchEmbed,
  TWITCH_READY_TIMEOUT_MS,
  twitchTime,
  type TwitchPlayer,
} from "./twitch-embed";
import { previewSourceFor, type PreviewSource } from "./use-preview-media";

export interface VodPlayerHandle {
  /** Show `timeS`. `settle` is false while a drag is still moving (seeks may be skipped). */
  seek(timeS: number, settle?: boolean): void;
  play(): void;
  pause(): void;
}

/** Fewest milliseconds between two seeks sent to Twitch's player while dragging. */
export const TWITCH_SEEK_INTERVAL_MS = 300;

/** How often (ms) the playhead follows a playing video. */
const TIME_REPORT_MS = 100;

/** After a seek, ignore Twitch's reported time this long unless it's near the target. */
const SEEK_GUARD_MS = 2000;

interface FrameProps {
  handleRef: RefObject<VodPlayerHandle | null>;
  onTime: (timeS: number) => void;
  onPlayingChange: (playing: boolean) => void;
}

/** The latest callbacks, readable from long-lived listeners without re-creating them. */
function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

// --- Twitch -----------------------------------------------------------------------------------

function TwitchFrame({
  videoId,
  timeS,
  handleRef,
  onTime,
  onPlayingChange,
  onStatus,
}: FrameProps & {
  videoId: string;
  /** The playhead: a player built (or built again) opens here. */
  timeS: number;
  onStatus: (status: TwitchStatus) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const callbacks = useLatest({ onTime, onPlayingChange, onStatus });
  const timeRef = useLatest(timeS);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let player: TwitchPlayer | null = null;
    let ready = false;
    let pendingSeek: number | null = null;
    let guard: { target: number; until: number } | null = null;
    let lastSeekAt = Number.NEGATIVE_INFINITY;
    // Seeks sent lately: Twitch answers each with a SEEK event, maybe after a newer one was sent.
    let sent: { timeS: number; at: number }[] = [];
    let trailing: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;

    // Twitch puts its iframe inside this element; it's removed with it on cleanup.
    const mount = document.createElement("div");
    mount.style.width = "100%";
    mount.style.height = "100%";
    host.appendChild(mount);

    const report = (timeS: number) => {
      if (guard) {
        if (Date.now() < guard.until && Math.abs(timeS - guard.target) > 2) {
          return;
        }
        guard = null;
      }
      callbacks.current.onTime(timeS);
    };
    const stopPolling = () => {
      clearInterval(poll);
      poll = undefined;
    };
    // Read when called, so the cleanup tells the timeline's current callback.
    const reportStopped = () => callbacks.current.onPlayingChange(false);
    const startPolling = () => {
      if (poll !== undefined) return;
      poll = setInterval(() => {
        if (player) report(player.getCurrentTime());
      }, TIME_REPORT_MS * 2.5);
    };
    const sendSeek = (timeS: number) => {
      if (!player) return;
      lastSeekAt = Date.now();
      sent = [
        ...sent.filter((s) => lastSeekAt - s.at < SEEK_GUARD_MS),
        {
          timeS,
          at: lastSeekAt,
        },
      ];
      player.seek(timeS);
    };

    handleRef.current = {
      seek(timeS, settle = true) {
        guard = { target: timeS, until: Date.now() + SEEK_GUARD_MS };
        if (!ready) {
          pendingSeek = timeS;
          return;
        }
        clearTimeout(trailing);
        const wait = TWITCH_SEEK_INTERVAL_MS - (Date.now() - lastSeekAt);
        if (settle || wait <= 0) {
          sendSeek(timeS);
        } else {
          trailing = setTimeout(() => sendSeek(timeS), wait);
        }
      },
      play() {
        player?.play();
      },
      pause() {
        player?.pause();
      },
    };

    // A new player (on first show, or again after the page was hidden) starts paused at the
    // playhead, whatever the last one was doing.
    callbacks.current.onPlayingChange(false);
    callbacks.current.onStatus("loading");
    const timeout = setTimeout(() => {
      if (!cancelled && !ready) callbacks.current.onStatus("timeout");
    }, TWITCH_READY_TIMEOUT_MS);

    loadTwitchEmbed()
      .then((Player) => {
        if (cancelled) return;
        player = new Player(mount, {
          video: videoId,
          parent: [window.location.hostname],
          width: "100%",
          height: "100%",
          autoplay: false,
          time: twitchTime(timeRef.current),
        });
        const created = player;
        created.addEventListener(Player.READY, () => {
          if (cancelled) return;
          ready = true;
          clearTimeout(timeout);
          callbacks.current.onStatus("ready");
          // Twitch's `time` is whole seconds and the playhead may have moved while it loaded.
          const target = pendingSeek ?? timeRef.current;
          pendingSeek = null;
          guard = { target, until: Date.now() + SEEK_GUARD_MS };
          sendSeek(target);
        });
        const started = () => {
          if (cancelled) return;
          callbacks.current.onPlayingChange(true);
          startPolling();
        };
        const stopped = () => {
          if (cancelled) return;
          stopPolling();
          callbacks.current.onPlayingChange(false);
        };
        created.addEventListener(Player.PLAY, started);
        created.addEventListener(Player.PLAYING, started);
        created.addEventListener(Player.PAUSE, stopped);
        created.addEventListener(Player.ENDED, stopped);
        // A seek from Twitch's own controls moves the playhead too. The answer to an older seek
        // of ours (a drag sends several) is ignored; the latest one, or a position we never
        // asked for, is where the player is.
        created.addEventListener(Player.SEEK, (params) => {
          const position = (params as { position?: unknown } | undefined)
            ?.position;
          if (cancelled || typeof position !== "number") return;
          const ours = sent.findLastIndex(
            (s) => Math.abs(s.timeS - position) < 1,
          );
          if (ours !== -1 && ours < sent.length - 1) return;
          guard = null;
          callbacks.current.onTime(position);
        });
      })
      .catch(() => {
        if (cancelled) return;
        clearTimeout(timeout);
        callbacks.current.onStatus("failed");
      });

    return () => {
      cancelled = true;
      clearTimeout(timeout);
      clearTimeout(trailing);
      stopPolling();
      handleRef.current = null;
      try {
        player?.pause();
      } catch {
        // A player that never got ready may not take commands; removing it stops it anyway.
      }
      player = null;
      // Hidden (another page shown) or gone: its iframe goes, and nothing plays.
      mount.remove();
      reportStopped();
    };
  }, [videoId, handleRef, callbacks, timeRef]);

  return (
    <div
      ref={hostRef}
      data-testid="vod-player-twitch"
      className="absolute inset-0 [&_iframe]:size-full"
    />
  );
}

// --- Preview files ----------------------------------------------------------------------------

function FileFrame({
  sources,
  timeS,
  momentId,
  momentsWithVideo,
  momentCount,
  muted,
  playing,
  handleRef,
  onTime,
  onPlayingChange,
  onSourceError,
  onTogglePlay,
}: FrameProps & {
  sources: readonly PreviewSource[];
  timeS: number;
  momentId: string | null;
  momentsWithVideo: number;
  momentCount: number;
  muted: boolean;
  playing: boolean;
  onSourceError: (url: string) => void;
  onTogglePlay: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingRef = useRef<number | null>(timeS);
  const callbacks = useLatest({ onTime, onPlayingChange });
  const timeRef = useLatest(timeS);

  // Keep playing from the file already loaded while it still covers the time; otherwise pick the
  // preview that shows it (a moment's own preview first).
  const [activeUrl, setActiveUrl] = useState<string | null>(null);
  const kept = sources.find(
    (s) => s.url === activeUrl && timeS >= s.startS && timeS <= s.endS,
  );
  const source = kept ?? previewSourceFor(timeS, sources, momentId);
  const sourceUrl = source?.url ?? null;
  if (sourceUrl !== activeUrl) setActiveUrl(sourceUrl);
  const sourceRef = useLatest(source);

  // Asked to play, but the file that shows the playhead isn't loaded yet.
  const wantPlayRef = useRef(false);
  const playingRef = useLatest(playing);

  /** Whether the file now loaded shows `timeS` (with a little slack at its ends). */
  function covers(current: PreviewSource | null, target: number): boolean {
    return (
      current !== null &&
      target >= current.startS - 0.5 &&
      target <= current.endS + 0.5
    );
  }

  function applySeek() {
    const video = videoRef.current;
    const current = sourceRef.current;
    const target = pendingRef.current;
    if (!video || !current || target === null) return;
    // A time in another file waits for that file (the next render loads it).
    if (!covers(current, target)) return;
    if (video.readyState < 1 || video.seeking) return;
    pendingRef.current = null;
    const offset = clamp(
      target - current.startS,
      0,
      current.endS - current.startS,
    );
    if (Math.abs(video.currentTime - offset) > 0.04) video.currentTime = offset;
  }

  function tryPlay() {
    const video = videoRef.current;
    const current = sourceRef.current;
    if (!wantPlayRef.current || !video || !current) return;
    if (!covers(current, pendingRef.current ?? timeRef.current)) return;
    // Play once the video is where the playhead is: a seek still waiting or in flight would
    // otherwise play from the old spot and lose the Play when it lands (`seeked` retries).
    if (video.readyState < 1 || video.seeking || pendingRef.current !== null) {
      return;
    }
    wantPlayRef.current = false;
    const played = video.play();
    // A browser can refuse (autoplay rules); the button then still says Play.
    if (played && typeof played.catch === "function") {
      played.catch(() => callbacks.current.onPlayingChange(false));
    }
  }

  function handleLoaded() {
    applySeek();
    tryPlay();
  }

  function handleSeeked() {
    applySeek();
    tryPlay();
  }

  // A newly loaded file starts at the playhead, and keeps playing if the last one was.
  useEffect(() => {
    if (sourceUrl === null) {
      wantPlayRef.current = false;
      if (playingRef.current) callbacks.current.onPlayingChange(false);
      return;
    }
    pendingRef.current ??= timeRef.current;
    if (playingRef.current) wantPlayRef.current = true;
  }, [sourceUrl, timeRef, playingRef, callbacks]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) video.muted = muted;
  }, [muted, sourceUrl]);

  // Hidden (another page shown over this one) or gone: a hidden <video> would keep playing, with
  // sound, so stop it and say so.
  useLayoutEffect(
    () => () => {
      wantPlayRef.current = false;
      const video = videoRef.current;
      video?.pause();
      callbacks.current.onPlayingChange(false);
    },
    [callbacks],
  );

  useEffect(() => {
    handleRef.current = {
      seek(target) {
        pendingRef.current = target;
        applySeek();
      },
      play() {
        wantPlayRef.current = true;
        tryPlay();
      },
      pause() {
        wantPlayRef.current = false;
        videoRef.current?.pause();
      },
    };
    return () => {
      handleRef.current = null;
    };
    // `applySeek` and `tryPlay` read refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleRef]);

  // While playing, follow the video at a steady rate (smoother than `timeupdate`), and stop at
  // the end of what the preview covers.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = 0;
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < TIME_REPORT_MS) return;
      last = now;
      const video = videoRef.current;
      const current = sourceRef.current;
      if (!video || !current || video.seeking) return;
      const timeS = current.startS + video.currentTime;
      if (timeS >= current.endS - 0.05) {
        video.pause();
        callbacks.current.onTime(current.endS);
        return;
      }
      callbacks.current.onTime(timeS);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, callbacks, sourceRef]);

  if (!source) {
    return (
      <FrameMessage
        title={`No video at ${formatTime(timeS)}`}
        detail={
          momentsWithVideo === 0
            ? "None of the top moments has video yet."
            : momentsWithVideo === momentCount
              ? "There's video around each top moment: pick one to watch it."
              : `There's video around ${momentsWithVideo} of the ${momentCount} top moments: pick one to watch it.`
        }
      />
    );
  }

  return (
    <>
      <video
        ref={videoRef}
        key={source.url}
        src={source.url}
        data-testid="vod-player-video"
        data-media-start={source.startS}
        playsInline
        preload="auto"
        disablePictureInPicture
        onLoadedMetadata={handleLoaded}
        onSeeked={handleSeeked}
        onPlay={() => callbacks.current.onPlayingChange(true)}
        onPause={() => callbacks.current.onPlayingChange(false)}
        onEnded={() => callbacks.current.onPlayingChange(false)}
        onError={() => onSourceError(source.url)}
        onClick={onTogglePlay}
        className="absolute inset-0 size-full cursor-pointer bg-surface-media object-contain"
      />
      {!playing && (
        // A large play mark for the mouse; the Play button under the player is the control.
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={onTogglePlay}
          className="absolute top-1/2 left-1/2 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-pill bg-black/55 text-white backdrop-blur-sm transition-transform duration-150 hover:scale-105 motion-reduce:transition-none sm:size-20"
        >
          <PlayIcon className="ml-1 size-7 sm:size-9" />
        </button>
      )}
    </>
  );
}

// --- Frame states -----------------------------------------------------------------------------

function FrameMessage({
  title,
  detail,
  onRetry,
}: {
  title: string;
  detail?: ReactNode;
  onRetry?: () => void;
}) {
  return (
    <div
      data-testid="vod-player-message"
      className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-6 text-center"
    >
      <p className="text-base font-semibold text-white/90 sm:text-lg">
        {title}
      </p>
      {detail && (
        <p className="max-w-md text-sm text-pretty text-white/65">{detail}</p>
      )}
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className={`mt-2 inline-flex h-8 items-center gap-1.5 rounded-pill bg-white/10 px-3 text-sm font-medium text-white transition-colors hover:bg-white/20 ${MEDIA_FOCUS_RING}`}
        >
          <RefreshIcon className="size-3.5" />
          Try again
        </button>
      )}
    </div>
  );
}

export function VodPlayer({
  ref,
  mode,
  sources,
  timeS,
  momentId,
  momentsWithVideo,
  momentCount,
  playing,
  muted,
  frameRef,
  onTime,
  onPlayingChange,
  onTwitchStatus,
  onSourceError,
  onTogglePlay,
  onRetry,
  twitchOpening = false,
}: {
  ref?: Ref<VodPlayerHandle>;
  mode: PlayerMode;
  sources: readonly PreviewSource[];
  /** The playhead: which preview file to show, and where a newly loaded one starts. */
  timeS: number;
  /** The moment under the playhead, whose own preview is preferred. */
  momentId: string | null;
  /** How many of the `momentCount` top moments a preview file covers (for the empty frame). */
  momentsWithVideo: number;
  momentCount: number;
  playing: boolean;
  muted: boolean;
  /** The 16:9 frame (for fullscreen). */
  frameRef?: Ref<HTMLDivElement>;
  onTime: (timeS: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onTwitchStatus: (status: TwitchStatus) => void;
  onSourceError: (url: string) => void;
  onTogglePlay: () => void;
  /** Set when the player fell back or found nothing: "Try again" chooses the source anew. */
  onRetry?: () => void;
  /** Twitch's player is still opening the VOD (it says so over the frame). */
  twitchOpening?: boolean;
}) {
  const handleRef = useRef<VodPlayerHandle | null>(null);
  useImperativeHandle(
    ref,
    () => ({
      seek: (t, settle) => handleRef.current?.seek(t, settle),
      play: () => handleRef.current?.play(),
      pause: () => handleRef.current?.pause(),
    }),
    [],
  );

  const note = mode.kind === "file" ? mode.note : null;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        ref={frameRef}
        data-testid="vod-player"
        data-mode={mode.kind}
        className="relative aspect-video w-full overflow-hidden rounded-card bg-surface-media sm:max-h-[max(14rem,calc(100dvh-23rem))]"
      >
        {mode.kind === "pending" && (
          <div
            role="status"
            aria-label="Loading the player…"
            className="absolute inset-0 bg-surface-control motion-safe:animate-pulse"
          />
        )}
        {mode.kind === "twitch" && (
          <TwitchFrame
            videoId={mode.videoId}
            timeS={timeS}
            handleRef={handleRef}
            onTime={onTime}
            onPlayingChange={onPlayingChange}
            onStatus={onTwitchStatus}
          />
        )}
        {mode.kind === "twitch" && twitchOpening && (
          // Until Twitch's player is ready (or gives up), say what's happening over it.
          <div
            role="status"
            data-testid="vod-player-opening"
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-surface-media text-sm text-white/75"
          >
            <span
              aria-hidden="true"
              className="size-6 rounded-full border-2 border-white/60 border-t-transparent motion-safe:animate-spin"
            />
            Opening the VOD on Twitch…
          </div>
        )}
        {mode.kind === "file" && (
          <FileFrame
            sources={sources}
            timeS={timeS}
            momentId={momentId}
            momentsWithVideo={momentsWithVideo}
            momentCount={momentCount}
            muted={muted}
            playing={playing}
            handleRef={handleRef}
            onTime={onTime}
            onPlayingChange={onPlayingChange}
            onSourceError={onSourceError}
            onTogglePlay={onTogglePlay}
          />
        )}
        {mode.kind === "none" && (
          <FrameMessage title="No video" detail={mode.note} onRetry={onRetry} />
        )}
      </div>
      {note && (
        <p
          data-testid="vod-player-note"
          className="flex items-start gap-1.5 text-sm text-ink-tertiary"
        >
          <InfoIcon className="mt-0.5 size-3.5" />
          <span>
            {note}
            {onRetry && (
              <>
                {" "}
                <button type="button" onClick={onRetry} className={TEXT_LINK}>
                  Try again
                </button>
              </>
            )}
          </span>
        </p>
      )}
    </div>
  );
}
