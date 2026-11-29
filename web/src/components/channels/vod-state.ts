// Pure helpers for the channel page's VOD tiles: what state a tile is in, where it opens, and
// the job options a bulk "Analyze" sends (the default profile's, § 9.10).

import type {
  ChannelVod,
  CreateJobRequest,
  Health,
  Job,
  JobSummary,
  ProfileSettings,
  Progress,
  State,
} from "@/lib/api/types";

/** What a tile needs to know about a job: from `POST /jobs` or `POST /jobs/status`. */
export interface TileJob {
  job_id: string;
  state: State;
  progress: Progress | null;
  queue_position: number | null;
}

/** A job the status check no longer finds (deleted, or lost with a mock server restart). */
export const MISSING_JOB = "missing";
export type TileJobEntry = TileJob | typeof MISSING_JOB;

export function tileJobFrom(job: Job | JobSummary): TileJob {
  return {
    job_id: job.job_id,
    state: job.state,
    progress: job.progress,
    queue_position: job.queue_position ?? null,
  };
}

export type VodTileState =
  | { kind: "idle" }
  | { kind: "analyzed"; jobId: string | null }
  | { kind: "queued"; jobId: string; position: number | null }
  | {
      kind: "running";
      jobId: string;
      percent: number | null;
      etaS: number | null;
      /** "Step 4 of 6" when the server has no overall estimate (§ 3.4). */
      stepLabel: string | null;
    }
  | { kind: "failed"; jobId: string };

/**
 * A tile's state. `localJobId` is a job this page queued for the VOD (newer than the listing's
 * `active_job_id`); `jobs` holds the latest status of every job the page watches.
 */
export function vodTileState(
  vod: ChannelVod,
  localJobId: string | undefined,
  jobs: Readonly<Record<string, TileJobEntry>>,
): VodTileState {
  const jobId = localJobId ?? vod.active_job_id ?? null;
  const entry = jobId ? jobs[jobId] : undefined;
  if (jobId && entry !== MISSING_JOB) {
    if (entry === undefined) {
      // Not checked yet: the listing says it's queued or running.
      return { kind: "queued", jobId, position: null };
    }
    switch (entry.state) {
      case "queued":
        return { kind: "queued", jobId, position: entry.queue_position };
      case "running":
        return { kind: "running", jobId, ...runningProgress(entry.progress) };
      case "done":
        return { kind: "analyzed", jobId };
      case "failed":
        return { kind: "failed", jobId };
      default:
        break;
    }
  }
  return vod.analyzed
    ? { kind: "analyzed", jobId: vod.last_job_id }
    : { kind: "idle" };
}

function runningProgress(progress: Progress | null): {
  percent: number | null;
  etaS: number | null;
  stepLabel: string | null;
} {
  const fraction = progress?.overall_fraction;
  if (typeof fraction === "number" && Number.isFinite(fraction)) {
    return {
      percent: Math.round(Math.min(1, Math.max(0, fraction)) * 100),
      etaS: progress?.eta_s ?? null,
      stepLabel: null,
    };
  }
  const stepLabel =
    progress && progress.stage_count > 0 && progress.stage_index > 0
      ? `Step ${progress.stage_index} of ${progress.stage_count}`
      : null;
  return { percent: null, etaS: null, stepLabel };
}

/** Whether the tile's job is still waiting or working. */
export function isActive(state: VodTileState): boolean {
  return state.kind === "queued" || state.kind === "running";
}

/** Whether select mode offers a checkbox: VODs not analyzed and not being analyzed. */
export function isSelectable(state: VodTileState): boolean {
  return state.kind === "idle" || state.kind === "failed";
}

/** Where a tile opens: the results, the progress screen, or the setup page for the VOD. */
export function vodHref(vod: ChannelVod, state: VodTileState): string {
  switch (state.kind) {
    case "analyzed":
      if (state.jobId)
        return `/jobs/${encodeURIComponent(state.jobId)}/results`;
      break;
    case "queued":
    case "running":
      return `/jobs/${encodeURIComponent(state.jobId)}`;
    default:
      break;
  }
  return `/new?vod=${encodeURIComponent(vod.video_id)}`;
}

/** The job IDs whose status the page should keep checking. */
export function watchedJobIds(
  jobIds: Iterable<string>,
  jobs: Readonly<Record<string, TileJobEntry>>,
): string[] {
  const ids = new Set<string>();
  for (const id of jobIds) {
    const entry = jobs[id];
    if (entry === MISSING_JOB) continue;
    if (
      entry === undefined ||
      entry.state === "queued" ||
      entry.state === "running"
    ) {
      ids.add(id);
    }
  }
  return [...ids].sort();
}

type JobOptionFields = Pick<
  CreateJobRequest,
  "outputs" | "layout" | "caption_style" | "captions" | "clip_length"
>;

/**
 * The default profile's options as `POST /jobs` fields. A layout or caption style the server
 * no longer lists is left to the server's default (§ 9.10). Without profiles, nothing is sent
 * and the server uses its defaults.
 */
export function defaultProfileJobOptions(
  settings: ProfileSettings | null,
  health: Health | null,
): JobOptionFields {
  const profile =
    settings?.profiles.find(
      (entry) => entry.profile_id === settings.default_profile_id,
    ) ?? settings?.profiles[0];
  if (!profile) return {};
  const options: JobOptionFields = {
    outputs: { ...profile.outputs },
    clip_length: profile.clip_length,
    captions: profile.captions,
  };
  const layouts = health?.layouts;
  if (profile.layout && (!layouts || layouts.includes(profile.layout))) {
    options.layout = profile.layout as CreateJobRequest["layout"];
  }
  const styles = health?.caption_styles ?? ["classic"];
  if (profile.caption_style && styles.includes(profile.caption_style)) {
    options.caption_style =
      profile.caption_style as CreateJobRequest["caption_style"];
  }
  return options;
}
