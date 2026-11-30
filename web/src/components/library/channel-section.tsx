"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";

import { CHANNEL_ROW } from "@/components/library/grids";
import {
  JobTile,
  UnknownChannelAvatar,
  type JobActions,
  type JobSelection,
} from "@/components/library/job-items";
import { Avatar } from "@/components/ui/avatar";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { IconButton } from "@/components/ui/icon-button";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/ui/icons";
import type { JobSummary } from "@/lib/api/types";
import { NO_CHANNEL, vodsLabel, type ChannelGroup } from "@/lib/library";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

/** How many of a channel's analyses its row shows; "Show all" narrows the library to the rest. */
export const CHANNEL_ROW_LIMIT = 20;

/** Whether a row that scrolls sideways has more before and after what's in view. */
function useScrollEnds(element: HTMLElement | null) {
  const [ends, setEnds] = useState({ before: false, after: false });
  useEffect(() => {
    if (!element) return;
    const update = () => {
      const max = element.scrollWidth - element.clientWidth;
      const before = element.scrollLeft > 1;
      const after = element.scrollLeft < max - 1;
      setEnds((prev) =>
        prev.before === before && prev.after === after
          ? prev
          : { before, after },
      );
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    const resize =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    resize?.observe(element);
    return () => {
      element.removeEventListener("scroll", update);
      resize?.disconnect();
    };
  }, [element]);
  return ends;
}

/**
 * A channel in the By channel view: its avatar and name (a link to the channel's page), how many
 * of its VODs were analyzed, "Show all" (the library narrowed to it), and its analyses as one
 * row of tiles that scrolls sideways, each opening its results. Jobs without a known channel get
 * the same section without a link.
 */
export function ChannelSection({
  channel,
  actions,
  flashId,
  selectionFor,
  onShowAll,
}: {
  channel: ChannelGroup;
  actions: JobActions;
  flashId: string | null;
  /** In select mode, a job's checkbox; undefined otherwise. */
  selectionFor: (job: JobSummary) => JobSelection | undefined;
  onShowAll: (channel: ChannelGroup) => void;
}) {
  const headingId = useId();
  const [fadeRef, fade] = useEdgeFade<HTMLUListElement>();
  const [row, setRow] = useState<HTMLUListElement | null>(null);
  const ends = useScrollEnds(row);
  const reducedMotion = usePrefersReducedMotion();
  const unknown = channel.key === NO_CHANNEL;
  const shown = channel.jobs.slice(0, CHANNEL_ROW_LIMIT);

  const setRowRef = useCallback(
    (element: HTMLUListElement | null) => {
      fadeRef(element);
      setRow(element);
    },
    [fadeRef],
  );

  function page(direction: -1 | 1) {
    if (!row) return;
    row.scrollBy({
      left: direction * row.clientWidth * 0.9,
      behavior: reducedMotion ? "auto" : "smooth",
    });
  }

  const avatar = unknown ? (
    <UnknownChannelAvatar size="lg" />
  ) : (
    <Avatar src={channel.avatarUrl} name={channel.name} size="lg" decorative />
  );

  return (
    <li className="flex min-w-0 flex-col gap-3 motion-safe:animate-rise-in">
      <div className="flex min-w-0 items-center gap-3">
        <h2
          id={headingId}
          className="flex min-w-0 items-center gap-3 text-title font-semibold text-ink-primary"
        >
          {channel.href ? (
            <Link
              href={channel.href}
              className={`group/chan flex min-w-0 items-center gap-3 rounded-card ${FOCUS_RING}`}
            >
              {avatar}
              <span className="truncate underline-offset-4 group-hover/chan:underline">
                {channel.name}
              </span>
            </Link>
          ) : (
            <>
              {avatar}
              <span className="truncate">{channel.name}</span>
            </>
          )}
        </h2>
        <span className="shrink-0 text-sm text-ink-tertiary tabular-nums">
          {vodsLabel(channel.count)}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {(ends.before || ends.after) && (
            <span className="hidden items-center gap-1 sm:flex">
              <IconButton
                label="Scroll left"
                size="sm"
                disabled={!ends.before}
                onClick={() => page(-1)}
              >
                <ChevronLeftIcon />
              </IconButton>
              <IconButton
                label="Scroll right"
                size="sm"
                disabled={!ends.after}
                onClick={() => page(1)}
              >
                <ChevronRightIcon />
              </IconButton>
            </span>
          )}
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Show all ${vodsLabel(channel.count)} of ${channel.name}`}
            onClick={() => onShowAll(channel)}
          >
            Show all
          </Button>
        </div>
      </div>
      <ul
        ref={setRowRef}
        role="list"
        aria-labelledby={headingId}
        style={fade}
        className={CHANNEL_ROW}
      >
        {shown.map((job) => (
          <JobTile
            key={job.job_id}
            job={job}
            actions={actions}
            highlighted={flashId === job.job_id}
            showChannel={false}
            selection={selectionFor(job)}
            className="snap-start"
          />
        ))}
      </ul>
    </li>
  );
}
