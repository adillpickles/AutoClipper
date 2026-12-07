"use client";

// Download, Share and Edit for one clip, as round icon buttons with tooltips and no words: small
// and quiet beside a grid tile's title, filled and larger in the list and the pop-up. Download
// and Share wait for the finished file; Edit always works. A clip nobody has asked for yet
// (`idle`, a job that made no clips) has "Render" in Download's place, which starts it.

import { useRouter } from "next/navigation";

import { ShareMenu } from "@/components/share-menu";
import { Button, ButtonLink, buttonClasses } from "@/components/ui/button";
import {
  IconButton,
  iconButtonClasses,
  IconLink,
  type IconButtonSize,
  type IconButtonVariant,
} from "@/components/ui/icon-button";
import { DownloadIcon, EditIcon, ShareIcon } from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";
import type { Candidate, VodSummary } from "@/lib/api/types";
import { isClipReady, type ClipExport } from "@/lib/clip-export";
import { buildClipFilename } from "@/lib/filenames";
import { titleFor } from "@/lib/reason";
import { sampleTourRunning } from "@/lib/sample-mode";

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
  /** `strong` (the default) beside a grid tile's title; `control` (filled) in the pop-up. */
  variant?: IconButtonVariant;
  size?: IconButtonSize;
}

/**
 * The clip pop-up's actions, with words: Download (the main action), Share and "Edit clip". The
 * same names for screen readers as the icon buttons ("Download clip 3").
 */
export function ClipLabeledActions({
  jobId,
  candidate,
  clip,
  vod,
  onRender,
}: Omit<ActionProps, "variant" | "size">) {
  const subject = `clip ${candidate.rank}`;
  const router = useRouter();
  const edit = editHref(jobId, candidate);
  const ready = isClipReady(clip);
  const filename = clipFilename(candidate, clip, vod);
  return (
    <>
      {clip.kind === "idle" && onRender ? (
        <Button
          size="lg"
          aria-label={`Render ${subject} to download it`}
          onClick={() => onRender(candidate)}
        >
          <DownloadIcon />
          Render
        </Button>
      ) : ready ? (
        <a
          href={clip.url}
          download={filename}
          aria-label={`Download ${subject}`}
          className={buttonClasses({ size: "lg", className: "max-sm:px-3.5" })}
        >
          <DownloadIcon />
          Download
        </a>
      ) : (
        <Button
          size="lg"
          aria-label={`Download ${subject} (not ready yet)`}
          disabled
        >
          <DownloadIcon />
          Download
        </Button>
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
          variant="secondary"
          size="lg"
          side="top"
          align="start"
        />
      ) : (
        <Button
          variant="secondary"
          size="lg"
          aria-label={`Share ${subject} (not ready yet)`}
          disabled
        >
          <ShareIcon />
          Share
        </Button>
      )}
      <ButtonLink
        variant="secondary"
        size="lg"
        href={edit}
        aria-label={`Edit ${subject}`}
        data-tour="clip-edit"
        onClick={(event) => {
          // The sample tour keeps Back for leaving it: the editor replaces the page.
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey ||
            !sampleTourRunning()
          ) {
            return;
          }
          event.preventDefault();
          router.replace(edit);
        }}
        // Snug on a phone, where the three share 343px, evenly spaced; at the end from 640px.
        className="max-sm:px-3.5 sm:ml-auto"
      >
        <EditIcon />
        Edit<span className="max-sm:hidden"> clip</span>
      </ButtonLink>
    </>
  );
}

/** Round download, share and edit buttons, each named for screen readers ("Edit clip 3"). */
export function ClipIconActions({
  jobId,
  candidate,
  clip,
  vod,
  onRender,
  variant = "strong",
  size = "md",
}: ActionProps) {
  const subject = `clip ${candidate.rank}`;
  const ready = isClipReady(clip);
  const filename = clipFilename(candidate, clip, vod);
  return (
    <>
      {clip.kind === "idle" && onRender ? (
        <IconButton
          variant={variant}
          size={size}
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
            className={iconButtonClasses({ variant, size })}
          >
            <DownloadIcon />
          </a>
        </Tooltip>
      ) : (
        <IconButton
          variant={variant}
          size={size}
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
          iconVariant={variant}
          iconSize={size}
          side="top"
          align="end"
        />
      ) : (
        <IconButton
          variant={variant}
          size={size}
          label={`Share ${subject} (not ready yet)`}
          disabled
        >
          <ShareIcon />
        </IconButton>
      )}
      <IconLink
        variant={variant}
        size={size}
        href={editHref(jobId, candidate)}
        label={`Edit ${subject}`}
      >
        <EditIcon />
      </IconLink>
    </>
  );
}
