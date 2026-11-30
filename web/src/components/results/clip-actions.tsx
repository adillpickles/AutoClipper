"use client";

// Download, Share and Edit for one clip: round icon buttons under a grid cover, or ghost
// text-and-icon buttons in the list and the pop-up. Download and Share wait for the finished
// file; Edit always works. A clip nobody has asked for yet (`idle`, a job that made no clips)
// has "Render" in Download's place, which starts it.

import { ShareMenu } from "@/components/share-menu";
import { buttonClasses, ButtonLink } from "@/components/ui/button";
import {
  IconButton,
  iconButtonClasses,
  IconLink,
} from "@/components/ui/icon-button";
import { DownloadIcon, EditIcon, ShareIcon } from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";
import type { Candidate, VodSummary } from "@/lib/api/types";
import { isClipReady, type ClipExport } from "@/lib/clip-export";
import { buildClipFilename } from "@/lib/filenames";
import { titleFor } from "@/lib/reason";

type Vod = Pick<
  VodSummary,
  "video_id" | "broadcaster_display_name" | "created_at"
>;

/** The clip's download name: the server's, or the same pattern built here (#166). */
export function clipFilename(
  candidate: Candidate,
  clip: ClipExport,
  vod: Vod,
): string {
  return (
    (clip.kind === "export" ? clip.export.filename : null) ??
    buildClipFilename({
      channel: vod.broadcaster_display_name ?? null,
      createdAt: vod.created_at ?? null,
      title: candidate.title ?? null,
      rank: candidate.rank,
      startS: clip.kind === "export" ? clip.export.start_s : candidate.start_s,
      fallbackId: vod.video_id,
    })
  );
}

export function editHref(jobId: string, candidate: Candidate): string {
  return `/jobs/${encodeURIComponent(jobId)}/results/${encodeURIComponent(candidate.candidate_id)}`;
}

interface ActionProps {
  jobId: string;
  candidate: Candidate;
  clip: ClipExport;
  vod: Vod;
  /** Starts rendering an `idle` clip. */
  onRender?: (candidate: Candidate) => void;
}

/** The grid tile's row: round 32px download, share and edit icon buttons in primary ink. */
export function ClipIconActions({
  jobId,
  candidate,
  clip,
  vod,
  onRender,
}: ActionProps) {
  const subject = `clip ${candidate.rank}`;
  const ready = isClipReady(clip);
  const filename = clipFilename(candidate, clip, vod);
  return (
    <>
      {clip.kind === "idle" && onRender ? (
        <IconButton
          variant="strong"
          label={`Render ${subject} to download it`}
          onClick={() => onRender(candidate)}
        >
          <DownloadIcon />
        </IconButton>
      ) : ready ? (
        <Tooltip content="Download">
          <a
            href={clip.url}
            download={filename}
            aria-label={`Download ${subject}`}
            className={iconButtonClasses({ variant: "strong" })}
          >
            <DownloadIcon />
          </a>
        </Tooltip>
      ) : (
        <IconButton
          variant="strong"
          label={`Download ${subject} (not ready yet)`}
          disabled
        >
          <DownloadIcon />
        </IconButton>
      )}
      {ready ? (
        <ShareMenu
          fileUrl={clip.url}
          filename={filename}
          title={titleFor(candidate)}
          channel={vod.broadcaster_display_name}
          videoId={vod.video_id}
          startS={clip.export.start_s}
          subject={subject}
          trigger="icon"
          iconVariant="strong"
          side="top"
          align="end"
        />
      ) : (
        <IconButton
          variant="strong"
          label={`Share ${subject} (not ready yet)`}
          disabled
        >
          <ShareIcon />
        </IconButton>
      )}
      <IconLink
        variant="strong"
        href={editHref(jobId, candidate)}
        label={`Edit ${subject}`}
      >
        <EditIcon />
      </IconLink>
    </>
  );
}

/** The list row's and pop-up's column: ghost Download, Share and Edit buttons with text. */
export function ClipTextActions({
  jobId,
  candidate,
  clip,
  vod,
  onRender,
}: ActionProps) {
  const subject = `clip ${candidate.rank}`;
  const ready = isClipReady(clip);
  const filename = clipFilename(candidate, clip, vod);
  const ghost = buttonClasses({
    variant: "ghost",
    size: "sm",
    className: "justify-start",
  });
  return (
    <div className="flex flex-wrap items-start gap-1 sm:flex-col sm:items-stretch">
      {clip.kind === "idle" && onRender ? (
        <button
          type="button"
          className={ghost}
          onClick={() => onRender(candidate)}
        >
          <DownloadIcon />
          Render to download <span className="sr-only">{subject}</span>
        </button>
      ) : ready ? (
        <a href={clip.url} download={filename} className={ghost}>
          <DownloadIcon />
          Download <span className="sr-only">{subject}</span>
        </a>
      ) : (
        <button type="button" disabled className={ghost}>
          <DownloadIcon />
          Download <span className="sr-only">{subject} (not ready yet)</span>
        </button>
      )}
      {ready ? (
        <ShareMenu
          fileUrl={clip.url}
          filename={filename}
          title={titleFor(candidate)}
          channel={vod.broadcaster_display_name}
          videoId={vod.video_id}
          startS={clip.export.start_s}
          subject={subject}
          variant="ghost"
          size="sm"
          align="end"
        />
      ) : (
        <button type="button" disabled className={ghost}>
          <ShareIcon />
          Share <span className="sr-only">{subject} (not ready yet)</span>
        </button>
      )}
      <ButtonLink
        href={editHref(jobId, candidate)}
        variant="ghost"
        size="sm"
        className="justify-start"
      >
        <EditIcon />
        Edit <span className="sr-only">{subject}</span>
      </ButtonLink>
    </div>
  );
}
