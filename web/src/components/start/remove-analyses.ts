// Removing analyses from the start page's Recent (#306): one at a time, or every finished one
// for a fresh start. `DELETE /jobs/{id}` (api-contract.md § 3.8) only takes finished jobs, and
// the list shows one row per VOD and source (§ 3.7): deleting the shown row can reveal an older
// analysis of the same source, so both helpers keep going until nothing they removed comes
// back. (A server whose delete takes the whole row at once just ends the loop sooner.)

import type { ApiClient } from "@/lib/api/client";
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

/**
 * Delete `job`, then any older analysis of the same VOD and file that takes its place in the
 * list, so the tile doesn't come back. Other analyses of the VOD (another range, another file)
 * were rows already and stay. Throws what the first delete throws.
 */
export async function removeAnalysis(
  client: JobsClient,
  job: JobSummary,
): Promise<void> {
  const seen = new Set(
    (await rowsOf(client, job.video_id)).map((r) => r.job_id),
  );
  seen.add(job.job_id);
  await client.deleteJob(job.job_id);
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const revealed = (await rowsOf(client, job.video_id)).filter(
      (row) =>
        !seen.has(row.job_id) &&
        row.video_path === job.video_path &&
        isRemovable(row),
    );
    if (revealed.length === 0) return;
    for (const row of revealed) {
      seen.add(row.job_id);
      await client.deleteJob(row.job_id);
    }
  }
}

/** Every finished analysis in the library: how many there are and how many are still running. */
export async function finishedAnalyses(
  client: JobsClient,
): Promise<{ removable: number; active: number }> {
  const rows = await listAll(client);
  const removable = rows.filter(isRemovable).length;
  return { removable, active: rows.length - removable };
}

export interface ClearOutcome {
  removed: number;
  /** Analyses the server refused to delete (a render still running, a file it couldn't remove). */
  failed: number;
}

/**
 * Delete every finished analysis, including the older ones each delete reveals. Running and
 * queued ones stay. `onProgress` gets the count removed so far.
 */
export async function clearFinishedAnalyses(
  client: JobsClient,
  onProgress?: (removed: number) => void,
): Promise<ClearOutcome> {
  const refused = new Set<string>();
  let removed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const targets = (await listAll(client)).filter(
      (row) => isRemovable(row) && !refused.has(row.job_id),
    );
    if (targets.length === 0) break;
    for (const row of targets) {
      try {
        await client.deleteJob(row.job_id);
        removed += 1;
        onProgress?.(removed);
      } catch {
        refused.add(row.job_id);
      }
    }
  }
  return { removed, failed: refused.size };
}
