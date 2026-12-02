"use client";

import { useState } from "react";

import { Avatar } from "@/components/ui/avatar";
import { FileVideoIcon } from "@/components/ui/icons";
import type { JobSummary } from "@/lib/api/types";
import {
  channelKey,
  channelName,
  coverHue,
  jobPercent,
  NO_CHANNEL,
} from "@/lib/library";

/**
 * A job's 16:9 cover: its VOD thumbnail, or, when there is none or it doesn't load, a cover
 * tinted in its channel's colour with the channel's avatar (a file icon without a channel), so
 * a missing thumbnail reads as a designed cover rather than an empty box. Failed jobs take a
 * red tint; a running job gets a progress edge along the bottom.
 */
export function JobCover({
  job,
  size = "large",
  zoom = false,
  emblem = true,
}: {
  job: JobSummary;
  /** `small` for the All view's row thumbnails: a smaller avatar or icon. */
  size?: "large" | "small";
  /** Grow the image a little while the tile is hovered (gallery tiles). */
  zoom?: boolean;
  /**
   * Draw the avatar or file icon in the middle of a cover without a thumbnail. Off where a status
   * pill sits in the middle (a running, queued or failed tile), so nothing peeks out around it.
   */
  emblem?: boolean;
}) {
  // The URL that failed to load, so a new thumbnail URL gets its own try.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src =
    job.thumbnail_url && job.thumbnail_url !== failedSrc
      ? job.thumbnail_url
      : null;
  const failed = job.state === "failed";

  return (
    <span className="relative block size-full overflow-hidden">
      {src ? (
        // Thumbnails are remote Twitch images or generated mock images.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          loading="lazy"
          onError={() => setFailedSrc(src)}
          className={`size-full object-cover transition-transform duration-200 ease-out ${
            zoom ? "group-hover/tile:scale-[1.03]" : ""
          }`}
        />
      ) : (
        <PlaceholderCover job={job} size={size} emblem={emblem} />
      )}
      {failed && (
        <span
          aria-hidden="true"
          data-testid="failed-cover"
          className={`absolute inset-0 ${
            src ? "bg-status-failed/20" : "bg-status-failed/25"
          }`}
        />
      )}
      {job.state === "running" && <ProgressEdge job={job} />}
    </span>
  );
}

/** The cover of a job without a thumbnail: its channel's tint and, with `emblem`, its avatar. */
function PlaceholderCover({
  job,
  size,
  emblem,
}: {
  job: JobSummary;
  size: "large" | "small";
  emblem: boolean;
}) {
  const hue = coverHue(job);
  const known = channelKey(job) !== NO_CHANNEL;
  return (
    <span
      aria-hidden="true"
      data-testid="placeholder-cover"
      className="flex size-full items-center justify-center"
      style={{
        backgroundImage: `radial-gradient(120% 90% at 20% 15%, hsl(${hue} 55% 30% / 0.9), transparent 60%), linear-gradient(135deg, hsl(${hue} 40% 17%), hsl(${(hue + 40) % 360} 45% 9%))`,
      }}
    >
      {emblem &&
        (known ? (
          <Avatar
            src={job.profile_image_url ?? null}
            name={channelName(job)}
            size={size === "small" ? "sm" : "xl"}
            decorative
            className="ring-2 ring-white/15"
          />
        ) : (
          <FileVideoIcon
            className={`text-white/55 ${size === "small" ? "size-4" : "size-8"}`}
          />
        ))}
    </span>
  );
}

/** A thin bar along the cover's bottom edge, filled to the job's progress. */
function ProgressEdge({ job }: { job: JobSummary }) {
  const percent = jobPercent(job.progress) ?? 0;
  return (
    <span
      aria-hidden="true"
      data-testid="progress-edge"
      className="absolute inset-x-0 bottom-0 h-1 bg-white/10"
    >
      <span
        className="block h-full bg-status-running transition-[width] duration-700 ease-out"
        style={{ width: `${Math.max(2, Math.min(100, percent))}%` }}
      />
    </span>
  );
}
