// Queuing channel VODs (`POST /jobs`, one after another) with the default profile's options:
// shared by a tile's process button, "Process all", select mode and the auto-process checker.

import { ApiRequestError, type ApiClient } from "@/lib/api/client";
import type { ChannelVod, CreateJobRequest, Job } from "@/lib/api/types";

import { claimVod, releaseVod, settleVod, type QueuedBy } from "./queue-ledger";
import {
  defaultProfileJobOptions,
  rejectedOptionFields,
  rejectedPassThrough,
  withoutOptionFields,
  type JobOptionField,
  type JobOptionFields,
} from "./vod-state";

/** The most VODs one "Process all" queues: a channel lists at most 20 (§ 9.7). */
export const MAX_QUEUE_BATCH = 20;

export type QueueClient = Pick<
  ApiClient,
  "createJob" | "getProfiles" | "getHealth"
>;

export interface ProfileOptions {
  options: JobOptionFields;
  /** Fields left out because the server doesn't offer the profile's value. */
  dropped: JobOptionField[];
  /** Profile fields sent as they are (`PASS_THROUGH_FIELDS`). */
  extra?: Record<string, unknown>;
}

/** The default profile's job options for this server (server defaults when it can't say). */
export async function loadDefaultOptions(
  client: QueueClient,
): Promise<ProfileOptions> {
  const [profiles, health] = await Promise.all([
    client.getProfiles().catch(() => null),
    client.getHealth().catch(() => null),
  ]);
  return defaultProfileJobOptions(profiles, health);
}

export interface QueueOutcome {
  /** Jobs created or reused, in order. */
  created: Job[];
  /** Video ID → its job. */
  queued: Record<string, string>;
  /** VODs whose request failed. */
  failed: string[];
  /** VODs another tab or click was already queuing. */
  skipped: string[];
  /** Profile fields left out (by the server's list or its answer). */
  dropped: JobOptionField[];
  /** The last error message the server sent, if any. */
  serverMessage: string | null;
}

/**
 * Queue `vods` in order with `profile`'s options. Each VOD is claimed in the ledger first and
 * skipped if a claim for it is in flight elsewhere. An option the server rejects is left out
 * (for the rest of the batch too) and the request sent again. `shouldContinue` is asked before
 * each VOD (the auto checker stops when its switch goes off); `onQueued` reports each job as
 * soon as it exists. At most `MAX_QUEUE_BATCH` VODs are sent.
 */
export async function queueVods(
  vods: readonly ChannelVod[],
  {
    client,
    channel,
    by,
    profile,
    shouldContinue = () => true,
    onQueued,
    now = () => Date.now(),
  }: {
    client: QueueClient;
    channel: string;
    by: QueuedBy;
    profile: ProfileOptions;
    shouldContinue?: () => boolean;
    onQueued?: (videoId: string, job: Job) => void;
    /** The clock the ledger's times come from (the checker's). */
    now?: () => number;
  },
): Promise<QueueOutcome> {
  let options = profile.options;
  let extra = { ...(profile.extra ?? {}) };
  const dropped = new Set<JobOptionField>(profile.dropped);
  const outcome: QueueOutcome = {
    created: [],
    queued: {},
    failed: [],
    skipped: [],
    dropped: [],
    serverMessage: null,
  };
  const seen = new Set<string>();
  for (const vod of vods.slice(0, MAX_QUEUE_BATCH)) {
    if (seen.has(vod.video_id)) continue;
    seen.add(vod.video_id);
    if (!shouldContinue()) break;
    if (!claimVod(vod.video_id, channel, by, new Date(now()))) {
      outcome.skipped.push(vod.video_id);
      continue;
    }
    try {
      let job: Job | null = null;
      while (job === null) {
        try {
          const request: CreateJobRequest = { vod: vod.url, ...options };
          job = (await client.createJob(Object.assign(request, extra))).job;
        } catch (error) {
          // An option the server rejects shouldn't block the analysis: leave out only the
          // fields it names and send the others again.
          const invalid =
            error instanceof ApiRequestError &&
            error.error.code === "invalid_request";
          const details = invalid ? error.error.details : null;
          const rejected = rejectedOptionFields(details, options);
          const rejectedExtra = rejectedPassThrough(details, extra);
          if (rejected.length === 0 && rejectedExtra.length === 0) throw error;
          options = withoutOptionFields(options, rejected);
          for (const field of rejected) dropped.add(field);
          extra = Object.fromEntries(
            Object.entries(extra).filter(
              ([key]) => !rejectedExtra.includes(key),
            ),
          );
        }
      }
      settleVod(vod.video_id, job.job_id);
      outcome.created.push(job);
      outcome.queued[vod.video_id] = job.job_id;
      onQueued?.(vod.video_id, job);
    } catch (error) {
      releaseVod(vod.video_id, new Date(now()));
      outcome.failed.push(vod.video_id);
      if (error instanceof ApiRequestError) {
        outcome.serverMessage = error.error.message;
      }
    }
  }
  outcome.dropped = [...dropped];
  return outcome;
}
