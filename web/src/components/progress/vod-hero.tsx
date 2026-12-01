"use client";

// The VOD, once and big (#307): its thumbnail as a large poster that opens the VOD on Twitch,
// and beside it (below on a phone) the title as the page's heading with the channel, which
// leads to that channel's analyses in the library, and the VOD's length. The progress view's
// steps sit under the heading.

import Link from "next/link";
import type { ReactNode } from "react";

import { Avatar } from "@/components/ui/avatar";
import { FOCUS_RING } from "@/components/ui/button";
import { ExternalLinkIcon, FilmIcon } from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";
import type { JobSummary } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import { libraryUrl } from "@/lib/library";

/** What the hero shows of the job's summary (§ 3.7); older servers may leave some out. */
export type HeroSummary =
  | (Pick<
      JobSummary,
      "title" | "broadcaster_display_name" | "duration_s" | "thumbnail_url"
    > &
      Partial<
        Pick<
          JobSummary,
          | "broadcaster_id"
          | "broadcaster_login"
          | "profile_image_url"
          | "exports"
          | "highlights"
        >
      >)
  | null;

/** The VOD's page on Twitch, for a Twitch video ID. */
export function twitchVodUrl(videoId: string): string | null {
  return /^\d+$/.test(videoId)
    ? `https://www.twitch.tv/videos/${videoId}`
    : null;
}

export function VodHero({
  videoId,
  summary,
  muted = false,
  scene,
  children,
}: {
  videoId: string;
  summary: HeroSummary;
  /** Dim the poster: queued, or stopped. */
  muted?: boolean;
  /** Drawn over the bottom of the poster. */
  scene?: ReactNode;
  /** Under the heading: the steps and what comes next. */
  children: ReactNode;
}) {
  return (
    // On a wide screen it sits in the middle of the page, like a player.
    <div className="grid w-full gap-6 sm:gap-8 lg:my-auto lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:items-center lg:gap-12 lg:pb-10">
      <Poster
        videoId={videoId}
        thumbnailUrl={summary?.thumbnail_url ?? null}
        muted={muted}
        scene={scene}
      />
      <div className="flex min-w-0 flex-col gap-7">
        <VodHeading videoId={videoId} summary={summary} />
        {children}
      </div>
    </div>
  );
}

function Poster({
  videoId,
  thumbnailUrl,
  muted,
  scene,
}: {
  videoId: string;
  thumbnailUrl: string | null;
  muted: boolean;
  scene?: ReactNode;
}) {
  const href = twitchVodUrl(videoId);
  const frame =
    "group relative block aspect-video w-full overflow-hidden rounded-card bg-surface-media";
  const body = (
    <>
      {thumbnailUrl ? (
        // Twitch thumbnails, or the mock's generated data: URLs.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={thumbnailUrl}
          alt=""
          className={`size-full object-cover transition-[opacity,filter] duration-300 ${
            muted ? "opacity-50 grayscale" : ""
          }`}
        />
      ) : (
        <span className="flex size-full items-center justify-center bg-surface-panel text-ink-tertiary">
          <FilmIcon className="size-10" />
        </span>
      )}
      {scene}
      {href && (
        <span
          aria-hidden="true"
          className="absolute top-3 right-3 flex size-9 items-center justify-center rounded-full bg-black/60 text-white opacity-0 backdrop-blur-sm transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
        >
          <ExternalLinkIcon className="size-4" />
        </span>
      )}
    </>
  );
  if (!href) return <div className={frame}>{body}</div>;
  return (
    <Tooltip content="Watch on Twitch">
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-label="Watch the VOD on Twitch (opens in a new tab)"
        className={`${frame} ${FOCUS_RING}`}
      >
        {body}
      </a>
    </Tooltip>
  );
}

function VodHeading({
  videoId,
  summary,
}: {
  videoId: string;
  summary: HeroSummary;
}) {
  const title = summary?.title ?? `VOD ${videoId}`;
  const channel = summary?.broadcaster_display_name ?? null;
  // The library narrows to a channel by its login or broadcaster ID (`?channel=`).
  const channelKey =
    summary?.broadcaster_login ?? summary?.broadcaster_id ?? null;
  const duration = summary?.duration_s ? formatTime(summary.duration_s) : null;
  const avatar = channel ? (
    <Avatar
      src={summary?.profile_image_url}
      name={channel}
      size="sm"
      decorative
    />
  ) : null;
  return (
    <div className="flex flex-col gap-3">
      <h1
        title={summary?.title ?? undefined}
        className="line-clamp-3 text-title font-semibold tracking-[-0.02em] text-balance break-words text-ink-primary sm:text-2xl lg:text-[1.75rem] lg:leading-tight"
      >
        {title}
      </h1>
      {(channel || duration) && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-ink-secondary">
          {channel &&
            (channelKey ? (
              <Tooltip content={`${channel}'s analyses`} describe>
                <Link
                  href={libraryUrl({ state: "all", channel: channelKey })}
                  className={`-mx-1 inline-flex items-center gap-2 rounded-pill px-1 font-medium text-ink-primary transition-colors hover:text-accent-hover ${FOCUS_RING}`}
                >
                  {avatar}
                  {channel}
                </Link>
              </Tooltip>
            ) : (
              <span className="inline-flex items-center gap-2 font-medium text-ink-primary">
                {avatar}
                {channel}
              </span>
            ))}
          {duration && (
            <span className="tabular-nums">
              <span className="sr-only">Length </span>
              {duration}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
