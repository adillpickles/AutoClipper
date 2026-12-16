"use client";

import { useEffect, useId, useState, type ReactNode } from "react";

import { Button, ButtonLink } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { ExternalLinkIcon } from "@/components/ui/icons";
import { formatEta, ordinal } from "@/components/ui/progress-pill";
import {
  ApiRequestError,
  getApiClient,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import type { AnalysisWarning, JobSummary } from "@/lib/api/types";
import { isYouTubeVideoId, videoPageUrl } from "@/lib/api/vod";
import { formatDateTime, formatTime, localFileName } from "@/lib/format";
import {
  analysesLabel,
  channelName,
  failureReason,
  hasRunningRender,
  jobDisplayTitle,
  jobHref,
  jobPercent,
  renderedFileCount,
  vodsLabel,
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
 * warnings (loaded from `GET /jobs/{job_id}`, which lists them) and the local file it used, if
 * any.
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
          {job.state === "failed" && (
            <Field label="Error">
              <span className="text-status-failed">{failureReason(job)}</span>
            </Field>
          )}
          <Field label="Analyzed">
            {formatDateTime(
              job.finished_at ?? job.started_at ?? job.created_at,
            )}
          </Field>
          <Field label={isYouTubeVideoId(job.video_id) ? "Video ID" : "VOD ID"}>
            <a
              href={videoPageUrl(job.video_id)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-control underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus-ring"
            >
              {job.video_id}
              <ExternalLinkIcon className="size-3.5 text-ink-tertiary" />
              <span className="sr-only">
                (opens {isYouTubeVideoId(job.video_id) ? "YouTube" : "Twitch"})
              </span>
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
          {/* Downloads and uploads both leave `video_path` null, so only a local file shows. */}
          {fileName && (
            <Field label="File">
              <span title={job.video_path ?? undefined}>{fileName}</span>
            </Field>
          )}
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
  /** What goes: one analysis, the selected ones, or every one in view that can go. */
  jobs: JobSummary[];
  /** "Clear all": every analysis of the current view that can be deleted. */
  all: boolean;
  /**
   * Analyses left out because they can't be deleted yet: they're still being analyzed, or one
   * of their clips is rendering (Clear all, or a selection that changed since it was made).
   */
  skipped: number;
  /**
   * What the server deletes, from an earlier delete's answer (`deleted_job_ids`, § 3.8): a
   * VOD's whole Library row (true), or only the analysis shown, which an older one of the same
   * VOD can replace (false). Null before any delete: the words then hold for either.
   */
  wholeRows: boolean | null;
  deleteExports: boolean;
  pending: boolean;
  /** Why a single delete failed. */
  error: string | null;
  /** After several deletes of which some failed: how many went, and why the rest didn't. */
  report: DeleteReport | null;
}

export interface DeleteReport {
  deleted: number;
  /** How many were asked for. */
  total: number;
  /** Each distinct reason, in the order first met. */
  reasons: string[];
}

/** "2 clips and 1 highlights video". */
function renderedFiles(job: JobSummary): string {
  const parts = [
    job.export_count > 0
      ? `${job.export_count} ${job.export_count === 1 ? "clip" : "clips"}`
      : null,
    job.highlights_count > 0
      ? `${job.highlights_count} ${
          job.highlights_count === 1 ? "highlights video" : "highlights videos"
        }`
      : null,
  ].filter(Boolean);
  return parts.join(" and ");
}

/** "Synthetic stream 1, Synthetic stream 2 and 7 more". */
function titlesSummary(jobs: readonly JobSummary[]): string {
  const titles = jobs.slice(0, 2).map(jobDisplayTitle);
  const rest = jobs.length - titles.length;
  if (rest <= 0) {
    return titles.length === 2 ? `${titles[0]} and ${titles[1]}` : titles[0];
  }
  return `${titles.join(", ")} and ${rest} more`;
}

/** "1 VOD", "3 VODs" on a server that deletes whole rows, else "1 analysis", "3 analyses". */
export function deleteUnitLabel(
  count: number,
  wholeRows: boolean | null,
): string {
  return wholeRows === true ? vodsLabel(count) : analysesLabel(count);
}

/** The dialog's title and its confirm button, by how many go. */
export function deleteWording(
  request: Pick<DeleteRequest, "jobs" | "all" | "wholeRows">,
): {
  title: string;
  confirm: string;
} {
  const count = request.jobs.length;
  if (count <= 1) {
    return {
      title:
        request.wholeRows === true
          ? "Delete this VOD?"
          : "Delete this analysis?",
      confirm: "Delete",
    };
  }
  const label = deleteUnitLabel(count, request.wholeRows);
  if (request.all)
    return { title: `Clear all ${label}?`, confirm: "Clear all" };
  return { title: `Delete ${label}?`, confirm: `Delete ${count}` };
}

/**
 * What a delete removes, in the server's terms: whole VODs, or the analyses shown (an older
 * analysis of the VOD then takes its place). Before the server has said which, only what's
 * true of both: the analysis shown goes.
 */
function removesText(single: boolean, wholeRows: boolean | null): string {
  if (wholeRows === true) {
    return single
      ? "Removes this VOD's analyses and clips from the library."
      : "Removes these VODs' analyses and clips from the library.";
  }
  if (wholeRows === false) {
    return single
      ? "Removes this analysis and its clips from the library. If the VOD has an older analysis, that one stays and takes its place."
      : "Removes these analyses and their clips from the library. A VOD with an older analysis keeps that one in its place.";
  }
  return single
    ? "Removes this analysis and its clips from the library."
    : "Removes these analyses and their clips from the library.";
}

/** "1 VOD stays: it's still being analyzed or rendering." */
function skippedText(skipped: number, wholeRows: boolean | null): string {
  const label = deleteUnitLabel(skipped, wholeRows);
  return skipped === 1
    ? `${label} stays: it's still being analyzed or rendering.`
    : `${label} stay: they're still being analyzed or rendering.`;
}

/**
 * Confirm deleting from the library (§ 3.8): what goes (on a server that deletes whole rows,
 * each VOD's analyses and clips; on an older one, the analyses shown; before a delete has
 * said which, the analyses shown, true of both), what stays (rendered
 * videos unless ticked, downloaded chat and audio, the VOD on Twitch, a local video file), and
 * whether the rendered videos go too. A render in progress blocks the delete. After a partial
 * failure it lists the ones left, how many went, and each reason.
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
  const { jobs, deleteExports, pending, error, skipped, wholeRows, report } =
    request;
  const single = jobs.length === 1 ? jobs[0] : null;
  const { title, confirm } = deleteWording(request);
  const fileName = single ? localFileName(single.video_path) : null;
  const renderFiles = renderedFileCount(jobs);
  const rendering = jobs.some(hasRunningRender);
  const close = () => {
    if (!pending) onClose();
  };

  return (
    <Dialog labelledBy={titleId} describedBy={descriptionId} onClose={close}>
      <DialogHeader
        titleId={titleId}
        title={title}
        description={jobs.length > 0 ? titlesSummary(jobs) : undefined}
        onClose={close}
      />
      <div className="flex flex-col gap-3 px-5 pb-2 text-sm text-ink-secondary sm:px-6">
        <p id={descriptionId} className="text-pretty">
          {removesText(single !== null, wholeRows)}
          {renderFiles > 0 &&
            " The rendered videos stay in your output folder unless you tick the box."}{" "}
          Downloaded chat and audio are kept, and the VOD on Twitch isn&apos;t
          touched
          {fileName ? `, nor your video file ${fileName}.` : "."}
        </p>

        {skipped > 0 && (
          <p className="text-pretty">{skippedText(skipped, wholeRows)}</p>
        )}

        {renderFiles > 0 && (
          <label className="flex cursor-pointer items-start gap-2.5 text-ink-primary">
            <input
              type="checkbox"
              checked={deleteExports}
              disabled={pending}
              onChange={(event) => onChange(event.target.checked)}
              className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[var(--accent)]"
            />
            <span className="text-pretty">
              {single
                ? `Also delete its ${renderedFiles(single)}`
                : `Also delete their ${renderFiles} rendered ${
                    renderFiles === 1 ? "video" : "videos"
                  }`}
            </span>
          </label>
        )}

        {rendering && (
          <p className="text-status-warning">
            {single
              ? "A clip or highlights video of this analysis is rendering. Wait for it to finish before deleting."
              : "A clip or highlights video of one of these analyses is rendering. Wait for it to finish before deleting."}
          </p>
        )}

        {error && (
          <p role="alert" className="font-medium text-status-failed">
            {error}
          </p>
        )}

        {report && (
          <div role="alert" className="flex flex-col gap-1 text-status-failed">
            <p className="font-medium">
              Deleted {report.deleted} of{" "}
              {deleteUnitLabel(report.total, wholeRows)}.{" "}
              {report.total - report.deleted} couldn&apos;t be deleted:
            </p>
            <ul className="flex list-disc flex-col gap-0.5 pl-5">
              {report.reasons.map((reason) => (
                <li key={reason} className="text-pretty">
                  {reason}
                </li>
              ))}
            </ul>
          </div>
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
          disabled={pending || rendering || jobs.length === 0}
          onClick={onConfirm}
        >
          {pending ? "Deleting…" : report ? "Try again" : confirm}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Confirm re-analyzing a VOD (§ 3.9): a fresh analysis of the same VOD and video source with
 * the same options, which becomes the VOD's Library tile. Confirming opens its progress.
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
          : `Couldn't start the new analysis. ${SERVER_UNREACHABLE_MESSAGE}`,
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
          {job.state === "failed"
            ? "A new analysis runs with the same options, and its progress opens. It replaces this one in the Library."
            : "A new analysis runs with the same options and renders its top clips again, and its progress opens. It replaces this one in the Library; these results and their clips stay on disk."}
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
