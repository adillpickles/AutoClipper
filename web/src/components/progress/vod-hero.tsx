"use client";

// The VOD, once and big (#307), laid out like the finished results' header (`ResultsHeader`,
// #308) so the switch from progress to clips isn't a jump: a centred group at the top of the
// page with the VOD's colours glowing faintly behind it, the thumbnail as a large poster that
// opens the VOD on Twitch (or the video on YouTube), and beside it (below on a phone) the title as the page's heading in
// the header's type, the channel (a link to its analyses in the Library) and, under them, the
// progress view's steps. The poster is larger than the finished header's thumbnail: while the
// analysis runs it carries the stage scene.

import Link from "next/link";
import type { ReactNode } from "react";

import { Avatar } from "@/components/ui/avatar";
import { FOCUS_RING } from "@/components/ui/button";
import { FilmIcon, PlayIcon } from "@/components/ui/icons";
import { MediaChip } from "@/components/ui/media-tile";
import { Tooltip } from "@/components/ui/tooltip";
import type { JobSummary } from "@/lib/api/types";
import { isYouTubeVideoId, videoFallbackTitle, watchPage } from "@/lib/api/vod";
import { formatTime } from "@/lib/format";
import { libraryUrl, YOUTUBE_CHANNEL_PREFIX } from "@/lib/library";

/** The header's glow spans the page column: from its own box out to the column's edges. */
const GLOW_INSET = {
  insetInline: "calc((100% - var(--app-main-w, calc(100% + 4rem))) / 2)",
} as const;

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

export function VodHero({
  videoId,
  summary,
  muted = false,
  scene,
  range = null,
  children,
}: {
  videoId: string;
  summary: HeroSummary;
  /** The part of the VOD being analyzed ("30:00–50:00 (20 min)"), or null for all of it. */
  range?: string | null;
  /** Dim the poster: queued, or stopped. */
  muted?: boolean;
  /** Drawn over the bottom of the poster. */
  scene?: ReactNode;
  /** Under the heading: the steps and what comes next. */
  children: ReactNode;
}) {
  const thumbnailUrl = summary?.thumbnail_url ?? null;
  return (
    <div className="relative isolate pt-2 pb-2 sm:pt-4">
      {thumbnailUrl && (
        // The VOD's own colors, faint, behind the view and fading into the page, as behind
        // the finished header.
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-[calc(-3rem-var(--app-topbar-h,3rem))] -bottom-10 -z-10 overflow-hidden"
          // Out to the page column's edges (`--app-main-w`), even where the page caps its width.
          style={GLOW_INSET}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={thumbnailUrl}
            alt=""
            className={`size-full scale-125 object-cover blur-3xl saturate-150 ${
              muted ? "opacity-15 grayscale" : "opacity-35"
            }`}
          />
          <div className="absolute inset-0 bg-linear-to-b from-surface-canvas/20 via-surface-canvas/55 to-surface-canvas" />
        </div>
      )}
      <div className="mx-auto flex w-full max-w-6xl flex-col items-center gap-6 md:flex-row md:items-start md:justify-center md:gap-10">
        <Poster
          videoId={videoId}
          thumbnailUrl={thumbnailUrl}
          durationS={summary?.duration_s ?? null}
          muted={muted}
          scene={scene}
        />
        <div className="flex w-full min-w-0 flex-col gap-7 md:max-w-md lg:max-w-lg">
          <VodHeading videoId={videoId} summary={summary} range={range} />
          {children}
        </div>
      </div>
    </div>
  );
}

function Poster({
  videoId,
  thumbnailUrl,
  durationS,
  muted,
  scene,
}: {
  videoId: string;
  thumbnailUrl: string | null;
  durationS: number | null;
  muted: boolean;
  scene?: ReactNode;
}) {
  const page = watchPage(videoId);
  const href = page?.url ?? null;
  const frame =
    "group/thumb relative block aspect-video w-full max-w-xl shrink-0 overflow-hidden rounded-large bg-surface-media shadow-[0_0_0_1px_rgb(255_255_255/0.08)] md:w-[22rem] lg:w-[30rem] xl:w-[34rem] 2xl:w-[40rem]";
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
        <span className="absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover/thumb:bg-black/35 group-focus-visible/thumb:bg-black/35">
          <span className="flex size-12 items-center justify-center rounded-full bg-black/60 text-white opacity-0 backdrop-blur-sm transition-opacity duration-200 group-hover/thumb:opacity-100 group-focus-visible/thumb:opacity-100">
            <PlayIcon className="size-5 translate-x-px" />
          </span>
        </span>
      )}
      {durationS ? (
        // The length, as on the finished header's thumbnail; at the top here, clear of the
        // stage scene. Screen readers hear it beside the channel.
        <span aria-hidden="true" className="absolute top-2 right-2">
          <MediaChip>{formatTime(durationS)}</MediaChip>
        </span>
      ) : null}
    </>
  );
  if (!href) return <div className={frame}>{body}</div>;
  return (
    <Tooltip content={`Watch on ${page?.site ?? "Twitch"}`}>
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-label={`Watch the ${page?.site === "YouTube" ? "video" : "VOD"} on ${page?.site ?? "Twitch"} (opens in a new tab)`}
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
  range,
}: {
  videoId: string;
  summary: HeroSummary;
  range: string | null;
}) {
  const title = summary?.title || videoFallbackTitle(videoId);
  const channel = summary?.broadcaster_display_name ?? null;
  // The library narrows to a channel by its login or broadcaster ID (`?channel=`); a YouTube
  // channel by its `yt:` key, so it never matches a Twitch login (#376).
  const youtube = isYouTubeVideoId(videoId);
  const channelId =
    summary?.broadcaster_id ?? summary?.broadcaster_login ?? null;
  const channelKey = youtube
    ? channelId && `${YOUTUBE_CHANNEL_PREFIX}${channelId}`
    : (summary?.broadcaster_login ?? summary?.broadcaster_id ?? null);
  const duration = summary?.duration_s ? formatTime(summary.duration_s) : null;
  const channelName = channel && (
    <>
      <Avatar
        src={summary?.profile_image_url}
        name={channel}
        size="sm"
        decorative
      />
      <span
        className={
          channelKey
            ? "group-hover/channel:underline group-hover/channel:underline-offset-4"
            : ""
        }
      >
        {channel}
      </span>
    </>
  );
  // The finished header's type and alignment: centred on a phone, beside the poster otherwise.
  return (
    <div className="flex flex-col items-center gap-3 text-center md:items-start md:text-left">
      <h1
        title={summary?.title ?? undefined}
        className="line-clamp-3 text-[1.375rem] leading-[1.2] font-semibold tracking-[-0.015em] text-balance break-words text-ink-primary md:text-[1.75rem]"
      >
        {title}
      </h1>
      {(channelName || duration || range) && (
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-sm text-ink-secondary md:justify-start">
          {channelName &&
            (channelKey ? (
              <Link
                href={libraryUrl({ state: "all", channel: channelKey })}
                aria-label={`${channel}'s analyses in the Library`}
                className={`group/channel -ml-0.5 inline-flex items-center gap-2 rounded-pill py-0.5 pr-1 pl-0.5 font-medium text-ink-primary ${FOCUS_RING}`}
              >
                {channelName}
              </Link>
            ) : (
              <span className="-ml-0.5 inline-flex items-center gap-2 py-0.5 pr-1 pl-0.5 font-medium text-ink-primary">
                {channelName}
              </span>
            ))}
          {duration && <span className="sr-only">{duration} long</span>}
          {range && (
            // The poster's length is the whole VOD's; this says what's being analyzed.
            <span
              data-testid="analysis-range"
              className="rounded-pill bg-surface-control px-2.5 py-0.5 tabular-nums"
            >
              Analyzing {range}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
