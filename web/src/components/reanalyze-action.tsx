"use client";

// Re-analyze (#187): analyzing a VOD again normally returns the finished analysis (§ 3.1), so
// this asks the server for a fresh one of the same VOD and video source (§ 3.9), then opens the
// new job's results page, which shows its progress. The new analysis becomes the VOD's Library
// row; this one stays on disk.

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import {
  ApiRequestError,
  getApiClient,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";

const FAILED = `Couldn't start the new analysis. ${SERVER_UNREACHABLE_MESSAGE}`;
const DEFAULT_DESCRIPTION =
  "A new analysis runs and renders its clips again. It replaces this one in the Library; these results and their clips stay on disk.";

/** Start a new analysis of `jobId`'s VOD and open its results page. */
export function useReanalyze(jobId: string) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reanalyze() {
    setPending(true);
    setError(null);
    try {
      const { job } = await getApiClient().reanalyzeJob(jobId);
      router.push(`/jobs/${encodeURIComponent(job.job_id)}/results`);
    } catch (caught) {
      setPending(false);
      setError(
        caught instanceof ApiRequestError ? caught.error.message : FAILED,
      );
    }
  }

  return { pending, error, reanalyze };
}

/** The results header's "Re-analyze": a confirm, since it renders every clip again. */
export function ReanalyzeDialog({
  jobId,
  onClose,
  description = DEFAULT_DESCRIPTION,
}: {
  jobId: string;
  onClose: () => void;
  /** What confirming does; the default assumes the current results are still on disk. */
  description?: string;
}) {
  const { pending, error, reanalyze } = useReanalyze(jobId);
  return (
    <Dialog
      labelledBy="reanalyze-title"
      describedBy="reanalyze-description"
      onClose={onClose}
    >
      <DialogHeader
        titleId="reanalyze-title"
        title="Analyze this video again?"
        descriptionId="reanalyze-description"
        description={description}
        onClose={onClose}
      />
      <div className="flex flex-col gap-3 px-5 pb-5 sm:px-6">
        {error && (
          <p role="alert" className="text-sm text-status-failed">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={pending}
            onClick={() => void reanalyze()}
          >
            {pending ? "Starting…" : "Re-analyze"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
