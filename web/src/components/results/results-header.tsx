"use client";

// The finished results' header: the VOD's thumbnail, big, beside its title (the one place the
// page names the VOD), the channel (a link to its analyses in the Library), the stream's date,
// Re-analyze as a visible button, and the VOD on Twitch (or the video on YouTube). The thumbnail's colors glow faintly
// behind it. When the server reused an earlier analysis (`?reused=1`), a line says these are the
// earlier clips and Re-analyze becomes the main button. Centred as a group; stacked on a phone.

import Link from "next/link";

import { Avatar } from "@/components/ui/avatar";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { iconButtonClasses, IconButton } from "@/components/ui/icon-button";
import {
  ArrowLeftIcon,
  CloseIcon,
  ExternalLinkIcon,
  FilmIcon,
  PlayIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { MediaChip } from "@/components/ui/media-tile";
import { Tooltip } from "@/components/ui/tooltip";
import type { VodSummary } from "@/lib/api/types";
import { videoFallbackTitle, watchPage } from "@/lib/api/vod";
import { formatBroadcastDate, formatTime } from "@/lib/format";
import { vodTimestampUrl } from "@/lib/share";

/** The header's glow spans the page column: from its own box out to the column's edges. */
const GLOW_INSET = {
  insetInline: "calc((100% - var(--app-main-w, calc(100% + 4rem))) / 2)",
} as const;

/** The top bar's way back: to the Library, with this analysis outlined when there is one. */
export function ResultsBackLink({ jobId }: { jobId: string | null }) {
  const href = jobId
    ? `/library?highlight=${encodeURIComponent(jobId)}`
    : "/library";
  return (
    <Link
      href={href}
      className={`-ml-1.5 inline-flex h-8 items-center gap-1.5 rounded-pill px-2 text-sm font-medium text-ink-secondary transition-colors hover:bg-surface-control hover:text-ink-primary ${FOCUS_RING}`}
    >
      <ArrowLeftIcon />
      Library
    </Link>
  );
}

/**
 * Where the Library lists this channel's analyses, by its `?channel=` value (`channelParam`: a
 * Twitch login or a YouTube channel's key); null without one, where there's nothing to link to.
 */
export function channelLibraryHref(
  channel: string | null | undefined,
): string | null {
  const trimmed = channel?.trim();
  return trimmed ? `/library?channel=${encodeURIComponent(trimmed)}` : null;
}

export function ResultsHeader({
  vod,
  thumbnailUrl,
  channel: channelValue,
  avatarUrl,
  reused,
  range = null,
  onReanalyze,
  onDismissReused,
}: {
  vod: VodSummary;
  /** The part of the VOD analyzed ("30:00–50:00 (20 min)"), or null for the whole stream. */
  range?: string | null;
  thumbnailUrl: string | null;
  /** The channel's `?channel=` value in the Library (`channelParam`). */
  channel?: string | null;
  avatarUrl?: string | null;
  /** The server opened an earlier finished analysis of this VOD. */
  reused: boolean;
  onReanalyze: () => void;
  onDismissReused: () => void;
}) {
  const twitch = vodTimestampUrl(vod.video_id);
  const youtube = watchPage(vod.video_id)?.site === "YouTube";
  const watchLabel = youtube
    ? "Watch the video on YouTube"
    : "Watch the VOD on Twitch";
  const channel = vod.broadcaster_display_name;
  const channelHref = channelLibraryHref(channelValue);
  const channelName = channel && (
    <>
      <Avatar src={avatarUrl} name={channel} size="sm" decorative />
      <span
        className={
          channelHref
            ? "group-hover/channel:underline group-hover/channel:underline-offset-4"
            : ""
        }
      >
        {channel}
      </span>
    </>
  );
  return (
    <header className="relative isolate pt-2 pb-2 sm:pt-4">
      {thumbnailUrl && (
        // The VOD's own colors, faint, behind the header and fading into the page.
        <div
          aria-hidden="true"
          data-testid="results-header-glow"
          className="pointer-events-none absolute top-[calc(-3rem-var(--app-topbar-h,3rem))] -bottom-10 -z-10 overflow-hidden"
          // Out to the page column's edges (`--app-main-w`), even where the page caps its width.
          style={GLOW_INSET}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={thumbnailUrl}
            alt=""
            className="size-full scale-125 object-cover opacity-35 blur-3xl saturate-150"
          />
          <div className="absolute inset-0 bg-linear-to-b from-surface-canvas/20 via-surface-canvas/55 to-surface-canvas" />
        </div>
      )}
      <div className="mx-auto flex max-w-5xl flex-col items-center gap-5 md:flex-row md:justify-center md:gap-8">
        <Thumbnail
          src={thumbnailUrl}
          href={twitch}
          durationS={vod.duration_s}
        />
        <div className="flex min-w-0 flex-col items-center gap-3 text-center md:items-start md:text-left">
          <h1 className="line-clamp-3 text-[1.375rem] leading-[1.2] font-semibold tracking-[-0.015em] text-balance break-words text-ink-primary max-md:px-2 md:text-[1.75rem]">
            {vod.title || videoFallbackTitle(vod.video_id)}
          </h1>
          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-sm text-ink-secondary md:justify-start">
            {channelName &&
              (channelHref ? (
                <Link
                  href={channelHref}
                  aria-label={`${channel}'s analyses in the Library`}
                  className={`group/channel -ml-0.5 inline-flex items-center gap-2 rounded-pill py-0.5 pr-1 pl-0.5 font-medium text-ink-primary ${FOCUS_RING}`}
                >
                  {channelName}
                </Link>
              ) : (
                // Without a login the Library can't list the channel, so it's not a link.
                <span className="-ml-0.5 inline-flex items-center gap-2 py-0.5 pr-1 pl-0.5 font-medium text-ink-primary">
                  {channelName}
                </span>
              ))}
            {vod.created_at && (
              <span className="tabular-nums">
                <span className="sr-only">
                  {youtube ? "Uploaded " : "Streamed "}
                </span>
                {formatBroadcastDate(vod.created_at)}
              </span>
            )}
            {vod.duration_s > 0 && (
              // Shown on the thumbnail, which screen readers skip.
              <span className="sr-only">{formatTime(vod.duration_s)} long</span>
            )}
            {range && (
              // The thumbnail's length is the whole VOD's; this says what was analyzed.
              <span
                data-testid="analysis-range"
                className="rounded-pill bg-surface-control px-2.5 py-0.5 tabular-nums"
              >
                Analyzed {range}
              </span>
            )}
          </div>
          {reused && (
            <p
              role="status"
              data-testid="reused-note"
              className="flex items-center gap-1 rounded-pill bg-accent-soft py-1 pr-1 pl-3 text-left text-sm text-accent-soft-ink"
            >
              <span>
                These are the clips from your earlier analysis of this{" "}
                {youtube ? "video" : "VOD"}.
              </span>
              <IconButton
                label="Dismiss"
                size="sm"
                tooltip={false}
                onClick={onDismissReused}
                className="text-accent-soft-ink hover:bg-white/10"
              >
                <CloseIcon />
              </IconButton>
            </p>
          )}
          <div className="flex items-center gap-2 pt-1">
            <Button
              variant={reused ? "primary" : "secondary"}
              size="md"
              onClick={onReanalyze}
            >
              <RefreshIcon />
              Re-analyze
            </Button>
            {twitch && (
              <Tooltip content={watchLabel}>
                <a
                  href={twitch}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={watchLabel}
                  className={iconButtonClasses({
                    variant: "control",
                    size: "lg",
                  })}
                >
                  <ExternalLinkIcon />
                </a>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}

/**
 * The VOD's 16:9 thumbnail with its length. It opens the VOD on Twitch for a pointer; keyboard
 * and screen-reader users have the same link as the button beside the title.
 */
function Thumbnail({
  src,
  href,
  durationS,
}: {
  src: string | null;
  href: string | null;
  durationS: number;
}) {
  const picture = (
    <>
      {src ? (
        // A Twitch thumbnail, or the mock's data: URL.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          className="size-full object-cover transition-transform duration-200 ease-out group-hover/thumb:scale-[1.02]"
        />
      ) : (
        <span className="flex size-full items-center justify-center bg-surface-panel text-ink-tertiary">
          <FilmIcon className="size-8" />
        </span>
      )}
      {href && (
        <span className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover/thumb:bg-black/35">
          <span className="flex size-12 items-center justify-center rounded-full bg-black/60 text-white opacity-0 backdrop-blur-sm transition-opacity duration-200 group-hover/thumb:opacity-100">
            <PlayIcon className="size-5 translate-x-px" />
          </span>
        </span>
      )}
      {durationS > 0 && (
        <span className="absolute right-2 bottom-2">
          <MediaChip>
            <span className="sr-only">Length</span> {formatTime(durationS)}
          </MediaChip>
        </span>
      )}
    </>
  );
  const frame =
    "group/thumb relative block aspect-video w-full max-w-md shrink-0 overflow-hidden rounded-large bg-surface-media shadow-[0_0_0_1px_rgb(255_255_255/0.08)] md:w-72 lg:w-80 2xl:w-96";
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      tabIndex={-1}
      aria-hidden="true"
      data-testid="results-thumbnail"
      className={frame}
    >
      {picture}
    </a>
  ) : (
    <div data-testid="results-thumbnail" className={frame}>
      {picture}
    </div>
  );
}
