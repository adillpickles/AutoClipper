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
  /** Ranked moments once done (a status check says; a created job doesn't). */
  candidate_count: number | null;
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
    candidate_count:
      "candidate_count" in job ? (job.candidate_count ?? null) : null,
  };
}

export type VodTileState =
  | { kind: "idle" }
  | {
      kind: "analyzed";
      /** The finished job to open, or null when none is known (analyzed outside the app). */
      jobId: string | null;
      /** How many moments it found, once known. */
      clips: number | null;
    }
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

function known(
  jobs: Readonly<Record<string, TileJobEntry>>,
  jobId: string | null | undefined,
): TileJob | null {
  if (!jobId) return null;
  const entry = jobs[jobId];
  return entry === undefined || entry === MISSING_JOB ? null : entry;
}

function analyzed(
  jobs: Readonly<Record<string, TileJobEntry>>,
  jobId: string | null,
): VodTileState {
  return {
    kind: "analyzed",
    jobId,
    clips: known(jobs, jobId)?.candidate_count ?? null,
  };
}

/**
 * A tile's state. `localJobId` is a job this browser queued for the VOD (this page, another tab
 * or the auto checker: newer than the listing); `jobs` holds the latest status of every job the
 * page watches; `finishedJobId` is a finished job found for an analyzed VOD the listing names
 * no job for. A queued or running job wins, then a finished analysis, then a failed attempt.
 */
export function vodTileState(
  vod: ChannelVod,
  localJobId: string | undefined,
  jobs: Readonly<Record<string, TileJobEntry>>,
  finishedJobId: string | null = null,
): VodTileState {
  const local = known(jobs, localJobId);
  const active = known(jobs, vod.active_job_id);
  for (const job of [local, active]) {
    if (job?.state === "queued") {
      return {
        kind: "queued",
        jobId: job.job_id,
        position: job.queue_position,
      };
    }
    if (job?.state === "running") {
      return {
        kind: "running",
        jobId: job.job_id,
        ...runningProgress(job.progress),
      };
    }
  }
  // Not checked yet: the listing says it's queued or running.
  if (vod.active_job_id && jobs[vod.active_job_id] === undefined) {
    return { kind: "queued", jobId: vod.active_job_id, position: null };
  }
  if (local?.state === "done") return analyzed(jobs, local.job_id);
  if (active?.state === "done") return analyzed(jobs, active.job_id);
  if (vod.analyzed) {
    const listed =
      vod.last_job_id && jobs[vod.last_job_id] !== MISSING_JOB
        ? vod.last_job_id
        : null;
    return analyzed(jobs, listed ?? finishedJobId);
  }
  if (local?.state === "failed") return { kind: "failed", jobId: local.job_id };
  if (active?.state === "failed") {
    return { kind: "failed", jobId: active.job_id };
  }
  return { kind: "idle" };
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

/**
 * Whether the VOD can be queued (a checkbox in select mode, the process button, "Process
 * all"): not analyzed and not being analyzed. A failed one can be tried again.
 */
export function isSelectable(state: VodTileState): boolean {
  return state.kind === "idle" || state.kind === "failed";
}

/** The setup page for a VOD: choose a range and options before analyzing. */
export function setupHref(vod: Pick<ChannelVod, "video_id">): string {
  return `/new?vod=${encodeURIComponent(vod.video_id)}`;
}

/**
 * Where a tile opens: the job's page (its results once done, its progress while it runs or
 * why it failed), or the setup page for a VOD with no job.
 */
export function vodHref(vod: ChannelVod, state: VodTileState): string {
  switch (state.kind) {
    case "analyzed":
      if (state.jobId) {
        return `/jobs/${encodeURIComponent(state.jobId)}/results`;
      }
      break;
    case "queued":
    case "running":
    case "failed":
      return `/jobs/${encodeURIComponent(state.jobId)}/results`;
    default:
      break;
  }
  return setupHref(vod);
}

/** How many tiles are in each state, for a channel's summary line. */
export interface StateCounts {
  analyzed: number;
  active: number;
  /** Not analyzed and not being analyzed (failed ones included). */
  open: number;
}

export function countStates(states: Iterable<VodTileState>): StateCounts {
  const counts: StateCounts = { analyzed: 0, active: 0, open: 0 };
  for (const state of states) {
    if (state.kind === "analyzed") counts.analyzed += 1;
    else if (isActive(state)) counts.active += 1;
    else counts.open += 1;
  }
  return counts;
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

/** The `POST /jobs` fields a profile fills in. */
export type JobOptionFields = Pick<
  CreateJobRequest,
  "outputs" | "layout" | "caption_style" | "captions" | "clip_length"
>;
export type JobOptionField = keyof JobOptionFields;

const OPTION_LABELS: Record<JobOptionField, string> = {
  outputs: "outputs",
  layout: "layout",
  caption_style: "caption style",
  captions: "captions setting",
  clip_length: "clip length",
};

function isOptionField(name: string): name is JobOptionField {
  return Object.hasOwn(OPTION_LABELS, name);
}

/**
 * Profile fields this page passes through to `POST /jobs` without knowing their shape: the
 * caption colours and placement a newer server keeps on profiles and jobs. Sent only when the
 * profile has them, and left out if the server rejects them.
 */
export const PASS_THROUGH_FIELDS = ["caption_options"] as const;

/** The default profile (or the first), or null without profiles. */
export function defaultProfile(
  settings: ProfileSettings | null,
): ProfileSettings["profiles"][number] | null {
  return (
    settings?.profiles.find(
      (entry) => entry.profile_id === settings.default_profile_id,
    ) ??
    settings?.profiles[0] ??
    null
  );
}

/**
 * The default profile's options as `POST /jobs` fields, and the ones left out because the
 * server's `/health` doesn't list them (a layout or caption style, § 9.10). Without profiles,
 * nothing is sent and the server uses its defaults; without a list to check against, the
 * option is sent and the server's answer decides (see `rejectedOptionFields`). `extra` holds
 * the pass-through fields the profile has.
 */
export function defaultProfileJobOptions(
  settings: ProfileSettings | null,
  health: Health | null,
): {
  options: JobOptionFields;
  dropped: JobOptionField[];
  extra: Record<string, unknown>;
} {
  const profile = defaultProfile(settings);
  if (!profile) return { options: {}, dropped: [], extra: {} };
  const extra: Record<string, unknown> = {};
  for (const field of PASS_THROUGH_FIELDS) {
    const value = (profile as unknown as Record<string, unknown>)[field];
    if (value !== undefined && value !== null) extra[field] = value;
  }
  const options: JobOptionFields = {
    outputs: { ...profile.outputs },
    clip_length: profile.clip_length,
    captions: profile.captions,
  };
  const dropped: JobOptionField[] = [];
  const layouts = health?.layouts;
  if (profile.layout) {
    if (!layouts || layouts.includes(profile.layout)) {
      options.layout = profile.layout as CreateJobRequest["layout"];
    } else {
      dropped.push("layout");
    }
  }
  const styles = health?.caption_styles;
  if (profile.caption_style) {
    if (!styles || styles.includes(profile.caption_style)) {
      options.caption_style =
        profile.caption_style as CreateJobRequest["caption_style"];
    } else {
      dropped.push("caption_style");
    }
  }
  return { options, dropped, extra };
}

/** The pass-through fields an `invalid_request` names in `details.fields`. */
export function rejectedPassThrough(
  details: Readonly<Record<string, unknown>> | null,
  extra: Readonly<Record<string, unknown>>,
): string[] {
  const fields = details?.fields;
  if (!Array.isArray(fields)) return [];
  const named = new Set<string>();
  for (const field of fields) {
    if (typeof field !== "string") continue;
    for (const part of field.split(".")) {
      if (Object.hasOwn(extra, part)) named.add(part);
    }
  }
  return [...named];
}

/**
 * The sent options an `invalid_request` names in `details.fields` (`layout`,
 * `outputs.highlights`, `body.caption_style`, …). Empty when it names none of them, so the
 * request was wrong for another reason.
 */
export function rejectedOptionFields(
  details: Readonly<Record<string, unknown>> | null,
  options: JobOptionFields,
): JobOptionField[] {
  const fields = details?.fields;
  if (!Array.isArray(fields)) return [];
  const named = new Set<JobOptionField>();
  for (const field of fields) {
    if (typeof field !== "string") continue;
    for (const part of field.split(".")) {
      if (isOptionField(part) && options[part] !== undefined) named.add(part);
    }
  }
  return [...named];
}

/** `options` without `fields`. */
export function withoutOptionFields(
  options: JobOptionFields,
  fields: readonly JobOptionField[],
): JobOptionFields {
  const next = { ...options };
  for (const field of fields) delete next[field];
  return next;
}

/** The quiet line under the toolbar when Analyze had to leave profile options out. */
export function droppedOptionsNotice(
  fields: readonly JobOptionField[],
): string | null {
  if (fields.length === 0) return null;
  const labels = fields.map((field) => OPTION_LABELS[field]);
  const list =
    labels.length === 1
      ? labels[0]
      : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return `Queued with the server's default ${list}: it doesn't offer the default profile's.`;
}
