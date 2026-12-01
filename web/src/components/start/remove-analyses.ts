// Removing analyses from the start page's Recent (#306): one VOD after a confirm, or every
// finished one for a fresh start. `DELETE /jobs/{id}` (api-contract.md § 3.8) only takes finished
// jobs, and the list shows one row per VOD, source and analysis (§ 3.7): deleting the shown row
// can reveal an older analysis of the same row, so both helpers delete those too, until nothing
// they removed comes back. (A server whose delete takes the whole row at once just ends that
// sooner.) They delete only what was counted when the user confirmed: a job that was running
// then is never deleted, even if it has finished since.

import {
  ApiRequestError,
  requestErrorMessage,
  type ApiClient,
} from "@/lib/api/client";
import type { JobSummary } from "@/lib/api/types";

type JobsClient = Pick<ApiClient, "listJobs" | "deleteJob">;

/** How many rounds of revealed analyses a removal follows before it stops. */
const MAX_PASSES = 10;
/** How many pages of 100 a full listing reads at most. */
const MAX_PAGES = 50;
const PAGE = 100;

/** Only a finished job can be deleted; a queued or running one is `409 job_in_progress`. */
export function isRemovable(job: JobSummary): boolean {
  return job.state === "done" || job.state === "failed";
}

/**
 * What makes jobs one Library row (§ 3.7): the VOD, the video file and the analysis (range and
 * clip length). An older job with the same key is hidden behind the row's newest one.
 */
export function rowKey(job: JobSummary): string {
  return JSON.stringify([
    job.video_id,
    job.video_path,
    job.options?.range_start_s ?? null,
    job.options?.range_end_s ?? null,
    job.options?.clip_length ?? null,
  ]);
}

async function listAll(client: JobsClient, q?: string): Promise<JobSummary[]> {
  const rows: JobSummary[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await client.listJobs({
      limit: PAGE,
      offset: page * PAGE,
      ...(q ? { q } : {}),
    });
    rows.push(...response.items);
    if (!response.has_more || response.items.length === 0) break;
  }
  return rows;
}

/** The rows of one VOD (`q` matches more than the ID, so the ID is checked exactly). */
async function rowsOf(
  client: JobsClient,
  videoId: string,
): Promise<JobSummary[]> {
  return (await listAll(client, videoId)).filter(
    (row) => row.video_id === videoId,
  );
}

/** Delete one job; one that's already gone (404) counts as deleted. */
async function deleteOne(client: JobsClient, jobId: string): Promise<void> {
  try {
    await client.deleteJob(jobId);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return;
    throw error;
  }
}

function olderThan(a: JobSummary, b: JobSummary): boolean {
  return Date.parse(a.created_at) <= Date.parse(b.created_at);
}

/**
 * Delete the older analyses of the same rows that the deletes of `deleted` revealed, so a removed
 * tile doesn't come back. `skip` holds jobs never to delete (seen before, or running when the
 * user confirmed).
 */
async function deleteRevealed(
  client: JobsClient,
  videoId: string,
  deleted: JobSummary[],
  skip: Set<string>,
): Promise<void> {
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const revealed = (await rowsOf(client, videoId)).filter(
      (row) =>
        !skip.has(row.job_id) &&
        isRemovable(row) &&
        deleted.some(
          (gone) => rowKey(gone) === rowKey(row) && olderThan(row, gone),
        ),
    );
    if (revealed.length === 0) return;
    for (const row of revealed) {
      skip.add(row.job_id);
      await deleteOne(client, row.job_id);
      deleted.push(row);
    }
  }
}

/**
 * Remove one Recent tile: delete `job`, then any older analysis of the same row the delete
 * reveals. Other analyses of the VOD (another range or file) are rows of their own and stay.
 * Throws what the first delete throws (a job already gone is fine).
 */
export async function removeAnalysis(
  client: JobsClient,
  job: JobSummary,
): Promise<void> {
  const skip = new Set(
    (await rowsOf(client, job.video_id)).map((row) => row.job_id),
  );
  skip.add(job.job_id);
  await deleteOne(client, job.job_id);
  await deleteRevealed(client, job.video_id, [job], skip);
}

/** What "Clear all" would remove, counted when its dialog opens. */
export interface ClearPlan {
  /** The finished analyses to delete, in list order. */
  targets: readonly JobSummary[];
  /** The VODs they belong to: what the dialog, the progress and the toast count. */
  vodCount: number;
  /** Queued or running analyses, which stay (and are never deleted, even if they finish). */
  activeIds: ReadonlySet<string>;
}

/** Count every finished analysis in the library, by VOD, and the ones still running. */
export async function planClear(client: JobsClient): Promise<ClearPlan> {
  const rows = await listAll(client);
  const targets = rows.filter(isRemovable);
  return {
    targets,
    vodCount: new Set(targets.map((row) => row.video_id)).size,
    activeIds: new Set(
      rows.filter((row) => !isRemovable(row)).map((row) => row.job_id),
    ),
  };
}

export interface ClearOutcome {
  /** VODs whose counted analyses are all gone. */
  removed: number;
  /** VODs with an analysis the server wouldn't delete. */
  failed: number;
  /** Why, in the server's words, for the first one that failed. */
  error: string | null;
}

/**
 * Delete what `plan` counted, VOD by VOD, with the older analyses each delete reveals. Nothing
 * else: a job that was queued or running when the plan was made stays. `onProgress` gets the
 * number of VODs done so far.
 */
export async function clearAnalyses(
  client: JobsClient,
  plan: ClearPlan,
  onProgress?: (vodsDone: number) => void,
): Promise<ClearOutcome> {
  const byVod = new Map<string, JobSummary[]>();
  for (const row of plan.targets) {
    byVod.set(row.video_id, [...(byVod.get(row.video_id) ?? []), row]);
  }
  const skip = new Set<string>([
    ...plan.activeIds,
    ...plan.targets.map((row) => row.job_id),
  ]);
  let removed = 0;
  let failed = 0;
  let error: string | null = null;
  let done = 0;
  for (const [videoId, rows] of byVod) {
    const deleted: JobSummary[] = [];
    let ok = true;
    for (const row of rows) {
      try {
        await deleteOne(client, row.job_id);
        deleted.push(row);
      } catch (caught) {
        ok = false;
        error ??= requestErrorMessage(caught);
      }
    }
    try {
      if (deleted.length > 0) {
        await deleteRevealed(client, videoId, deleted, skip);
      }
    } catch (caught) {
      ok = false;
      error ??= requestErrorMessage(caught);
    }
    if (ok) removed += 1;
    else failed += 1;
    done += 1;
    onProgress?.(done);
  }
  return { removed, failed, error };
}
