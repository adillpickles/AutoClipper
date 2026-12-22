"use client";

// What a clip's 9:16 frame shows before its video can play: the render's progress pill, a
// failed render with "Try again", "Render" for a clip nobody has asked for yet (a job that made
// no clips), or why the clip can't be exported. Shared by the grid's covers and the list's and
// pop-up's player.

import { Button } from "@/components/ui/button";
import { ProgressPill } from "@/components/ui/progress-pill";
import { clipFailure, renderPercent, type ClipExport } from "@/lib/clip-export";

/** A pill for a clip that's still on its way: queued or "Rendering 40%". */
export function ClipProgressPill({
  clip,
  size = "md",
}: {
  clip: ClipExport;
  size?: "sm" | "md";
}) {
  if (clip.kind === "pending")
    return <ProgressPill size={size} state="queued" />;
  if (clip.kind !== "export") return null;
  // (An idle clip has no pill: its frame offers "Render" instead.)
  if (clip.export.state === "queued") {
    return <ProgressPill size={size} state="queued" />;
  }
  if (clip.export.state !== "running") return null;
  return (
    <ProgressPill
      size={size}
      state="running"
      label="Rendering"
      percent={renderPercent(clip.export.progress)}
    />
  );
}

/**
 * Why a clip's render failed in the server's (or the request's) own words, or null when it said
 * nothing more than that it failed.
 */
export function failureReason(clip: ClipExport): string | null {
  if (clip.kind === "error") return clip.message.trim() || null;
  if (clip.kind === "export" && clip.export.state === "failed") {
    return clip.export.error?.message?.trim() || null;
  }
  return null;
}

/**
 * The centre of a clip's frame while there's no video: progress, a failure with a retry, or the
 * reason it can't be exported. `compact` is for grid covers (the pill, the server's reason for a
 * failure in one short line, and the retry).
 */
export function ClipStatus({
  clip,
  onRetry,
  onRender,
  videoFailed = false,
  compact = false,
  subject,
}: {
  clip: ClipExport;
  onRetry: () => void;
  /** Starts rendering an `idle` clip. */
  onRender?: () => void;
  videoFailed?: boolean;
  compact?: boolean;
  /** "clip 3", for the retry's accessible name. */
  subject: string;
}) {
  if (videoFailed) {
    return (
      <p
        role="status"
        className="max-w-48 text-center text-sm text-pretty text-white/80"
      >
        This clip can&apos;t be played here. Download it instead.
      </p>
    );
  }
  if (clip.kind === "unavailable") {
    return compact ? (
      <span className="inline-flex h-6 items-center rounded-pill bg-black/70 px-2 text-2xs font-semibold text-white/80 backdrop-blur-md">
        No video
      </span>
    ) : (
      <p
        role="status"
        className="max-w-48 text-center text-sm text-pretty break-words text-white/80"
      >
        {clip.message}
      </p>
    );
  }
  if (clip.kind === "idle") {
    return onRender ? (
      <Button variant="media" size="sm" onClick={onRender}>
        Render <span className="sr-only">{subject}</span>
      </Button>
    ) : null;
  }
  const failure = clipFailure(clip);
  if (failure !== null) {
    // A grid cover says why in one short line when the server said ("couldn't be fetched, try
    // again later"), so it shows without opening the clip.
    const reason = compact ? failureReason(clip) : failure;
    return (
      <div
        role="alert"
        className={`flex flex-col items-center ${compact ? "gap-2" : "gap-2.5"}`}
      >
        <ProgressPill
          size={compact ? "sm" : "md"}
          state="failed"
          label="Render failed"
        />
        {reason !== null &&
          (compact ? (
            <p
              data-testid="clip-failure-reason"
              title={reason}
              className="line-clamp-2 max-w-full px-1 text-center text-2xs leading-4 text-pretty break-words text-white/80"
            >
              {reason}
            </p>
          ) : (
            <p className="max-w-48 text-center text-sm text-pretty break-words text-white/80">
              {reason}
            </p>
          ))}
        <Button variant="media" size="sm" onClick={onRetry}>
          Try again <span className="sr-only">rendering {subject}</span>
        </Button>
      </div>
    );
  }
  // Not a live region on grid covers: ten of them would announce every poll. The toolbar's
  // "N ready" says when clips finish.
  return (
    <div role={compact ? undefined : "status"}>
      <ClipProgressPill clip={clip} size={compact ? "sm" : "md"} />
    </div>
  );
}
