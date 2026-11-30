"use client";

import Link from "next/link";
import type { ReactNode, Ref } from "react";

import { Tooltip } from "./tooltip";

export interface MediaTileOverlays {
  topLeft?: ReactNode;
  topRight?: ReactNode;
  bottomLeft?: ReactNode;
  bottomRight?: ReactNode;
  /** Centered over the cover (a ProgressPill, a play button). */
  center?: ReactNode;
}

/** A duration or other short label for a cover corner ("2:14:07"). */
export function MediaChip({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex h-5 items-center rounded-[0.3125rem] bg-black/70 px-1.5 text-2xs font-semibold text-white tabular-nums backdrop-blur-sm ${className}`}
    >
      {children}
    </span>
  );
}

/**
 * A 16:9, 9:16 or square cover with overlay slots, then a title line and a meta line: the building
 * block of the library, channel and results grids.
 *
 * With `href` (or `onOpen`) the whole tile opens it: the title is the link or button and its
 * hit area stretches over the cover. Interactive things in `overlays`, `belowCover` or
 * `actions` sit above that area, so they stay clickable. `selection` adds a checkbox in the
 * top-left corner. `titleTooltip` shows a line of explanation (a clip's reason) on hover and
 * keyboard focus, and is also the link's description for screen readers.
 */
export function MediaTile({
  aspect = "16/9",
  src,
  alt = "",
  cover,
  title,
  meta,
  href,
  onOpen,
  overlays = {},
  belowCover,
  titleTooltip,
  describedBy,
  actions,
  actionsWrap = false,
  selection,
  dimmed = false,
  highlighted = false,
  tint,
  titleLines = 1,
  appear = false,
  id,
  ref,
  className = "",
}: {
  /** "1/1" fits a 9:16 clip centred on a blurred fill (the results grid). */
  aspect?: "16/9" | "9/16" | "1/1";
  /** The cover image. */
  src?: string | null;
  alt?: string;
  /** Custom cover content instead of `src` (a video poster, a skeleton). */
  cover?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  href?: string;
  onOpen?: () => void;
  overlays?: MediaTileOverlays;
  /**
   * A row between the cover and the title, e.g. a clip's colored score on the left and round
   * download, share and edit buttons on the right.
   */
  belowCover?: ReactNode;
  /** One line shown in a tooltip on the title (a clip's reason). */
  titleTooltip?: ReactNode;
  /**
   * The id of an element that describes the tile to screen readers (a job's status, which the
   * cover only shows visually). Without `titleTooltip`.
   */
  describedBy?: string;
  /** Controls beside the title (a ⋯ menu, icon buttons). */
  actions?: ReactNode;
  /**
   * Let `actions` drop under the title when the tile is too narrow for both on one line (a
   * row of three icon buttons beside a two-line title). Off by default: they stay beside it.
   */
  actionsWrap?: boolean;
  selection?: {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    /** The checkbox's accessible name ("Select Synthetic stream 1"). */
    label: string;
  };
  /** Already handled (an analyzed VOD): the cover fades to 70 %. */
  dimmed?: boolean;
  /** Briefly outline the tile in the accent (a just-created job). */
  highlighted?: boolean;
  /** A failed job's red tint over the cover image (a tile without one stays neutral). */
  tint?: "failed";
  titleLines?: 1 | 2;
  /** Rise in when mounted (motion-safe only). */
  appear?: boolean;
  /** For `?highlight=` deep links: scroll the tile into view by id or ref. */
  id?: string;
  ref?: Ref<HTMLElement>;
  className?: string;
}) {
  const openable = Boolean(href || onOpen);
  const titleClass = `text-left text-sm font-medium text-ink-primary ${
    titleLines === 2 ? "line-clamp-2" : "truncate"
  } ${openable ? "outline-none before:absolute before:inset-0 before:z-[1] before:content-['']" : ""}`;
  // The title's own positioned box: screen-reader-only text in a title (", analyzed") is placed
  // and clipped inside the cut-off line, not at the end of the full title, past the tile's edge.
  const titleText = <span className="relative">{title}</span>;

  const titleElement = href ? (
    <Link
      href={href}
      data-tile-open=""
      aria-describedby={describedBy}
      className={titleClass}
    >
      {titleText}
    </Link>
  ) : onOpen ? (
    <button
      type="button"
      data-tile-open=""
      aria-describedby={describedBy}
      onClick={onOpen}
      className={titleClass}
    >
      {titleText}
    </button>
  ) : (
    <p tabIndex={titleTooltip ? 0 : undefined} className={titleClass}>
      {titleText}
    </p>
  );

  return (
    <article
      id={id}
      ref={ref}
      className={`group/tile relative flex min-w-0 flex-col gap-2 ${
        appear ? "motion-safe:animate-rise-in" : ""
      } ${className}`}
    >
      <div
        className={`relative overflow-hidden rounded-card bg-surface-media outline-2 outline-offset-2 transition-[outline-color] duration-200 ${
          aspect === "9/16"
            ? "aspect-[9/16]"
            : aspect === "1/1"
              ? "aspect-square"
              : "aspect-video"
        } ${
          highlighted ? "outline-accent" : "outline-transparent"
        } group-has-[[data-tile-open]:focus-visible]/tile:outline-focus-ring`}
      >
        <div
          className={`size-full transition-opacity duration-200 ${
            dimmed ? "opacity-70" : ""
          }`}
        >
          {cover ??
            (src ? (
              // Thumbnails are remote Twitch images or local media URLs.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={src}
                alt={alt}
                loading="lazy"
                className={`size-full object-cover transition-transform duration-200 ease-out ${
                  openable ? "group-hover/tile:scale-[1.02]" : ""
                }`}
              />
            ) : (
              <span
                aria-hidden="true"
                className="block size-full bg-surface-control"
              />
            ))}
        </div>
        {tint === "failed" && (cover || src) && (
          <span
            aria-hidden="true"
            className="absolute inset-0 bg-status-failed/20"
          />
        )}
        {overlays.center && (
          <div className="absolute inset-0 flex items-center justify-center p-2">
            {overlays.center}
          </div>
        )}
        {overlays.topLeft && !selection && (
          <div className="absolute top-2 left-2 z-[2] flex items-center gap-1">
            {overlays.topLeft}
          </div>
        )}
        {overlays.topRight && (
          <div className="absolute top-2 right-2 z-[2] flex items-center gap-1">
            {overlays.topRight}
          </div>
        )}
        {overlays.bottomLeft && (
          <div className="absolute bottom-2 left-2 z-[2] flex items-center gap-1">
            {overlays.bottomLeft}
          </div>
        )}
        {overlays.bottomRight && (
          <div className="absolute right-2 bottom-2 z-[2] flex items-center gap-1">
            {overlays.bottomRight}
          </div>
        )}
        {selection && (
          <label className="absolute top-2 left-2 z-[2] inline-flex size-6 cursor-pointer items-center justify-center rounded-control bg-black/60 backdrop-blur-sm">
            <input
              type="checkbox"
              aria-label={selection.label}
              checked={selection.checked}
              onChange={(event) =>
                selection.onCheckedChange(event.target.checked)
              }
              className="size-4 cursor-pointer"
            />
          </label>
        )}
      </div>
      {belowCover && (
        <div className="relative z-[2] flex min-w-0 items-center gap-2">
          {belowCover}
        </div>
      )}
      <div
        className={`flex min-w-0 items-start ${
          actionsWrap ? "flex-wrap gap-x-2 gap-y-1" : "gap-2"
        }`}
      >
        <div
          className={`flex min-w-0 flex-1 flex-col gap-0.5 ${
            actionsWrap ? "basis-32" : ""
          }`}
        >
          {titleTooltip ? (
            <Tooltip content={titleTooltip} side="bottom" describe>
              {titleElement}
            </Tooltip>
          ) : (
            titleElement
          )}
          {meta && (
            <p className="truncate text-sm text-ink-tertiary tabular-nums">
              {meta}
            </p>
          )}
        </div>
        {actions && (
          <div
            className={`relative z-[2] flex shrink-0 items-center gap-0.5 ${
              actionsWrap ? "-mx-1.5 -my-1" : ""
            }`}
          >
            {actions}
          </div>
        )}
      </div>
    </article>
  );
}
