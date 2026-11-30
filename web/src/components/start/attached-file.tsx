"use client";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  AlertCircleIcon,
  CheckIcon,
  CloseIcon,
  FileVideoIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { formatBytes } from "@/lib/format";
import type { UploadEntry } from "@/lib/upload-store";

/** Upload progress in whole percent, or null before the first report. */
export function uploadPercent(entry: UploadEntry): number | null {
  const fraction = entry.progress?.fraction;
  return fraction === null || fraction === undefined
    ? null
    : Math.round(Math.min(1, Math.max(0, fraction)) * 100);
}

/** What the upload is doing, in a few words: "Uploading 45%", "Checking…", "Uploaded". */
export function uploadStatusText(entry: UploadEntry): string {
  if (entry.status === "done") return "Uploaded";
  if (entry.status === "cancelled") return "Upload cancelled";
  if (entry.status === "failed") return "Upload failed";
  const percent = uploadPercent(entry);
  if (percent === null) return "Uploading";
  return percent >= 100 ? "Checking the video…" : `Uploading ${percent}%`;
}

/**
 * The attached video as a chip: a file icon, its name and size, then the upload's progress (a
 * thin bar), a check when it's on the server, or a red retry when it failed; ✕ removes it.
 */
export function AttachedFile({
  entry,
  prefix,
  canRetry,
  onRetry,
  onRemove,
  className = "",
}: {
  entry: UploadEntry;
  /** Words before the name ("Using your file:"). */
  prefix?: string;
  canRetry: boolean;
  onRetry: () => void;
  onRemove: () => void;
  className?: string;
}) {
  const failed = entry.status === "failed" || entry.status === "cancelled";
  const percent = uploadPercent(entry);
  const status = uploadStatusText(entry);
  return (
    <div
      data-testid="attached-file"
      data-status={entry.status}
      className={`relative flex min-w-0 items-center gap-2.5 overflow-hidden rounded-control py-1.5 pr-1 pl-2.5 ${
        failed ? "bg-status-failed-soft" : "bg-surface-control"
      } ${className}`}
    >
      <span
        aria-hidden="true"
        className={failed ? "text-status-failed" : "text-ink-secondary"}
      >
        {failed ? (
          <AlertCircleIcon className="size-4" />
        ) : (
          <FileVideoIcon className="size-4" />
        )}
      </span>
      <p className="flex min-w-0 flex-1 items-baseline gap-2 text-sm">
        <span
          className="min-w-0 truncate text-ink-primary"
          title={entry.filename}
        >
          {prefix && <span className="text-ink-secondary">{prefix} </span>}
          {entry.filename}
        </span>
        <span className="shrink-0 text-2xs text-ink-tertiary tabular-nums">
          {formatBytes(entry.size)}
        </span>
      </p>
      <span
        role="status"
        className={`flex shrink-0 items-center gap-1 text-2xs tabular-nums ${
          failed
            ? "text-status-failed"
            : entry.status === "done"
              ? "text-status-done"
              : "text-ink-secondary"
        }`}
      >
        {entry.status === "done" && (
          <CheckIcon
            aria-hidden="true"
            className="size-3.5"
            strokeWidth={2.5}
          />
        )}
        <span className={entry.status === "done" ? "sr-only" : undefined}>
          {status}
        </span>
      </span>
      {failed && canRetry && (
        <Button
          variant="ghost"
          size="sm"
          onClick={onRetry}
          className="h-7 px-2"
        >
          <RefreshIcon aria-hidden="true" className="size-3.5" />
          Try again
        </Button>
      )}
      <IconButton
        label={
          entry.status === "uploading"
            ? "Cancel upload and remove file"
            : "Remove file"
        }
        size="sm"
        onClick={onRemove}
      >
        <CloseIcon />
      </IconButton>
      {entry.status === "uploading" && (
        <span
          role="progressbar"
          aria-label="Video upload progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
          className="absolute inset-x-0 bottom-0 h-0.5 bg-transparent"
        >
          <span
            className="block h-full bg-status-running transition-[width] duration-200 ease-out"
            style={{ width: `${percent ?? 0}%` }}
          />
        </span>
      )}
    </div>
  );
}
