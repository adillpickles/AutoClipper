"use client";

import { useEffect, useId, useState, type ReactNode } from "react";

import { Button, ButtonLink } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { ExternalLinkIcon } from "@/components/ui/icons";
import { formatEta, ordinal } from "@/components/ui/progress-pill";
import { ApiRequestError, getApiClient } from "@/lib/api/client";
import type { AnalysisWarning, JobSummary } from "@/lib/api/types";
import { formatDateTime, formatTime, localFileName } from "@/lib/format";
import {
  channelName,
  hasRunningRender,
  jobDisplayTitle,
  jobHref,
  jobPercent,
} from "@/lib/library";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-3 py-2.5 text-sm">
      <dt className="text-ink-secondary">{label}</dt>
      <dd className="min-w-0 break-words text-ink-primary tabular-nums">
        {children}
      </dd>
    </div>
  );
}

function statusText(job: JobSummary): string {
  switch (job.state) {
    case "running": {
      const percent = jobPercent(job.progress);
      const eta =
        job.progress?.eta_s != null ? formatEta(job.progress.eta_s) : "";
      return [
        "Running",
        percent === null ? null : `${percent}%`,
        job.progress?.message,
        eta,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "queued":
      return job.queue_position
        ? `Queued · ${ordinal(job.queue_position)} in line`
        : "Queued";
    case "failed":
      return job.error?.code === "interrupted" ? "Interrupted" : "Failed";
    default:
      return "Done";
  }
}

function renderCount(available: number, missing: number): string {
  return missing > 0
    ? `${available} (${missing} missing on disk)`
    : `${available}`;
}

type WarningsView =
  | { kind: "loading" }
  | { kind: "loaded"; warnings: AnalysisWarning[] }
  | { kind: "error" };

/**
 * A job's details: when it was analyzed, the VOD ID, how many moments and renders it has, its
 * warnings (loaded from `GET /jobs/{job_id}`, which lists them) and the file it used.
 */
export function JobDetailsDialog({
  job,
  onClose,
}: {
  job: JobSummary;
  onClose: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const [warnings, setWarnings] = useState<WarningsView>(
    job.warning_count > 0
      ? { kind: "loading" }
      : { kind: "loaded", warnings: [] },
  );

  const jobId = job.job_id;
  const warningCount = job.warning_count;
  useEffect(() => {
    if (warningCount === 0) return;
    let cancelled = false;
    getApiClient()
      .getJob(jobId)
      .then((full) => {
        if (!cancelled)
          setWarnings({ kind: "loaded", warnings: full.warnings });
      })
      .catch(() => {
        if (!cancelled) setWarnings({ kind: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, warningCount]);

  const fileName = localFileName(job.video_path);
  const channel =
    job.broadcaster_display_name || job.broadcaster_login
      ? channelName(job)
      : null;

  return (
    <Dialog
      labelledBy={titleId}
      describedBy={channel ? descriptionId : undefined}
      onClose={onClose}
    >
      <DialogHeader
        titleId={titleId}
        title={jobDisplayTitle(job)}
        description={channel ?? undefined}
        descriptionId={descriptionId}
        onClose={onClose}
      />
      <div className="overflow-y-auto px-5 pb-2 sm:px-6">
        <dl className="flex flex-col divide-y divide-border-subtle">
          <Field label="Status">{statusText(job)}</Field>
          {job.state === "failed" && job.error && (
            <Field label="Error">
              <span className="text-status-failed">{job.error.message}</span>
            </Field>
          )}
          <Field label="Analyzed">
            {formatDateTime(
              job.finished_at ?? job.started_at ?? job.created_at,
            )}
          </Field>
          <Field label="VOD ID">
            <a
              href={`https://www.twitch.tv/videos/${job.video_id}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-control underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus-ring"
            >
              {job.video_id}
              <ExternalLinkIcon className="size-3.5 text-ink-tertiary" />
              <span className="sr-only">(opens Twitch)</span>
            </a>
          </Field>
          {job.duration_s !== null && (
            <Field label="Length">{formatTime(job.duration_s)}</Field>
          )}
          <Field label="Moments">
            {job.candidate_count === null ? "–" : job.candidate_count}
          </Field>
          <Field label="Exported clips">
            {renderCount(job.export_count, job.missing_export_count)}
          </Field>
          {(job.highlights_count > 0 || job.missing_highlights_count > 0) && (
            <Field label="Highlights">
              {renderCount(job.highlights_count, job.missing_highlights_count)}
            </Field>
          )}
          <Field label="Warnings">
            {warnings.kind === "loading" && (
              <span className="text-ink-secondary">
                {job.warning_count} · loading…
              </span>
            )}
            {warnings.kind === "error" && (
              <span className="text-ink-secondary">
                {job.warning_count} (couldn&apos;t load them)
              </span>
            )}
            {warnings.kind === "loaded" &&
              (warnings.warnings.length === 0 ? (
                "None"
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {warnings.warnings.map((warning, index) => (
                    <li
                      key={`${warning.code}-${index}`}
                      className="text-pretty"
                    >
                      {warning.message}
                    </li>
                  ))}
                </ul>
              ))}
          </Field>
          <Field label="File">
            {fileName ? (
              <span title={job.video_path ?? undefined}>{fileName}</span>
            ) : (
              <span className="text-ink-secondary">Downloaded from Twitch</span>
            )}
          </Field>
          {!job.result_available && job.state === "done" && (
            <Field label="Result">
              <span className="text-status-warning">
                The saved result file is missing on disk.
              </span>
            </Field>
          )}
        </dl>
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-5 pt-3 pb-5 sm:px-6">
        <Button variant="secondary" size="md" onClick={onClose}>
          Close
        </Button>
        <ButtonLink href={jobHref(job)} variant="primary" size="md">
          {job.state === "done" && job.result_available
            ? "Open results"
            : job.state === "queued" || job.state === "running"
              ? "View progress"
              : "View status"}
        </ButtonLink>
      </div>
    </Dialog>
  );
}

export interface DeleteRequest {
  job: JobSummary;
  deleteExports: boolean;
  pending: boolean;
  error: string | null;
}

/**
 * Confirm deleting a finished or failed analysis: what goes from disk, and whether to delete
 * its rendered MP4s too. A render in progress blocks it (§ 3.8).
 */
export function DeleteJobDialog({
  request,
  onChange,
  onConfirm,
  onClose,
}: {
  request: DeleteRequest;
  onChange: (deleteExports: boolean) => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const { job, deleteExports, pending, error } = request;
  const title = jobDisplayTitle(job);
  const fileName = localFileName(job.video_path);
  const renderFiles = job.export_count + job.highlights_count;
  const rendering = hasRunningRender(job);
  const close = () => {
    if (!pending) onClose();
  };

  return (
    <Dialog labelledBy={titleId} describedBy={descriptionId} onClose={close}>
      <DialogHeader
        titleId={titleId}
        title="Delete this analysis?"
        description={title}
        onClose={close}
      />
      <div className="flex flex-col gap-3 px-5 pb-2 text-sm text-ink-secondary sm:px-6">
        <p id={descriptionId} className="text-pretty">
          This removes the job from the library index and deletes its saved
          analysis result JSON on disk.{" "}
          {renderFiles === 0
            ? "Any original local video file you provided is never deleted."
            : fileName
              ? `Your original local video file (${fileName}) is never deleted.`
              : "Any original local video file is never deleted."}
        </p>

        {renderFiles > 0 && (
          <label className="flex cursor-pointer items-start gap-2.5 rounded-control bg-surface-control px-3 py-2.5 text-ink-primary">
            <input
              type="checkbox"
              checked={deleteExports}
              disabled={pending}
              onChange={(event) => onChange(event.target.checked)}
              className="mt-0.5 size-4 shrink-0 rounded accent-status-failed"
            />
            <span className="text-pretty">
              Also delete {renderFiles} rendered{" "}
              {renderFiles === 1 ? "MP4 file" : "MP4 files"} from disk (
              {[
                job.export_count > 0
                  ? `${job.export_count} ${job.export_count === 1 ? "clip" : "clips"}`
                  : null,
                job.highlights_count > 0
                  ? `${job.highlights_count} highlights`
                  : null,
              ]
                .filter(Boolean)
                .join(", ")}
              ). Leave unchecked to keep rendered MP4s on disk.
            </span>
          </label>
        )}

        {rendering && (
          <p className="text-status-warning">
            A clip or highlights video of this analysis is rendering. Wait for
            it to finish before deleting.
          </p>
        )}

        {error && (
          <p role="alert" className="font-medium text-status-failed">
            {error}
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-5 pt-3 pb-5 sm:px-6">
        <Button
          variant="secondary"
          size="md"
          disabled={pending}
          onClick={close}
        >
          Cancel
        </Button>
        <Button
          variant="danger"
          size="md"
          disabled={pending || rendering}
          onClick={onConfirm}
        >
          {pending ? "Deleting…" : "Confirm delete"}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Confirm re-analyzing a VOD (§ 3.9): a fresh analysis of the same VOD and video source with
 * the same options, which becomes the VOD's Library tile.
 */
export function ReanalyzeDialog({
  job,
  onConfirm,
  onClose,
}: {
  job: JobSummary;
  /** Starts the analysis (`POST /jobs/{job_id}/reanalyze`); the dialog shows its error. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reanalyze() {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
    } catch (caught) {
      setPending(false);
      setError(
        caught instanceof ApiRequestError
          ? caught.error.message
          : "Couldn't start the new analysis. Check that AutoClipper is running and try again.",
      );
    }
  }

  const close = () => {
    if (!pending) onClose();
  };

  return (
    <Dialog labelledBy={titleId} describedBy={descriptionId} onClose={close}>
      <DialogHeader
        titleId={titleId}
        title="Analyze this VOD again?"
        description={jobDisplayTitle(job)}
        onClose={close}
      />
      <div className="flex flex-col gap-3 px-5 pb-2 text-sm text-ink-secondary sm:px-6">
        <p id={descriptionId} className="text-pretty">
          A new analysis runs with the same options and renders its top clips
          again. It replaces this one in the Library; these results and their
          clips stay on disk.
        </p>
        {error && (
          <p role="alert" className="font-medium text-status-failed">
            {error}
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-5 pt-3 pb-5 sm:px-6">
        <Button
          variant="secondary"
          size="md"
          disabled={pending}
          onClick={close}
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          size="md"
          disabled={pending}
          onClick={() => void reanalyze()}
        >
          {pending ? "Starting…" : "Re-analyze"}
        </Button>
      </div>
    </Dialog>
  );
}
