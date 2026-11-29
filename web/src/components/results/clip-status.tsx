"use client";

// What a clip's 9:16 frame shows before its video can play: the render's progress pill, a
// failed render with "Try again", or why the clip can't be exported. Shared by the grid's
// covers and the list's and pop-up's player.

import { Button } from "@/components/ui/button";
import { ProgressPill } from "@/components/ui/progress-pill";
import {
  clipFailure,
  renderPercent,
  type ClipExport,
} from "@/lib/clip-export";

/** A pill for a clip that's still on its way: queued or "Rendering 40%". */
export function ClipProgressPill({ clip }: { clip: ClipExport }) {
  if (clip.kind === "pending") return <ProgressPill state="queued" />;
  if (clip.kind !== "export") return null;
  if (clip.export.state === "queued") return <ProgressPill state="queued" />;
  if (clip.export.state !== "running") return null;
  return (
    <ProgressPill
      state="running"
      label="Rendering"
      percent={renderPercent(clip.export.progress)}
    />
  );
}

/**
 * The centre of a clip's frame while there's no video: progress, a failure with a retry, or the
 * reason it can't be exported. `compact` is for grid covers (no message text, just the pill and
 * the retry).
 */
export function ClipStatus({
  clip,
  onRetry,
  videoFailed = false,
  compact = false,
  subject,
}: {
  clip: ClipExport;
  onRetry: () => void;
  videoFailed?: boolean;
  compact?: boolean;
  /** "clip 3", for the retry's accessible name. */
  subject: string;
}) {
  if (videoFailed) {
    return (
      <p
        role="status"
        className="max-w-48 text-center text-xs text-pretty text-white/80"
      >
        This clip can&apos;t be played here. Download it instead.
      </p>
    );
  }
  if (clip.kind === "unavailable") {
    return compact ? (
      <ProgressPill state="failed" label="No video" />
    ) : (
      <p
        role="status"
        className="max-w-48 text-center text-xs text-pretty text-white/80"
      >
        {clip.message}
      </p>
    );
  }
  const failure = clipFailure(clip);
  if (failure !== null) {
    return (
      <div role="alert" className="flex flex-col items-center gap-2.5">
        <ProgressPill state="failed" label="Render failed" />
        {!compact && (
          <p className="max-w-48 text-center text-xs text-pretty text-white/80">
            {failure}
          </p>
        )}
        <Button variant="media" size="sm" onClick={onRetry}>
          Try again<span className="sr-only"> rendering {subject}</span>
        </Button>
      </div>
    );
  }
  return (
    <div role="status">
      <ClipProgressPill clip={clip} />
    </div>
  );
}
