// The Library's logic that doesn't need React: what a job is called, where it opens, how far
// along it is, how jobs group by channel, and the list and count requests (§ 3.7).

import { ordinal } from "@/components/ui/progress-pill";
import type { Status } from "@/components/ui/status";
import { ApiRequestError, getApiClient } from "@/lib/api/client";
import type {
  JobSummary,
  ListJobsParams,
  Progress,
  State,
} from "@/lib/api/types";
import { isYouTubeVideoId } from "@/lib/api/vod";
import { localFileName } from "@/lib/format";

/** The three ways to look at the library. Gallery is the default. */
export type LibraryLayout = "channels" | "all" | "gallery";
export const LIBRARY_LAYOUTS: readonly LibraryLayout[] = [
  "channels",
  "all",
  "gallery",
];

export type StateFilter = "all" | State;

export const STATE_FILTERS: ReadonlyArray<{
  value: StateFilter;
  label: string;
  tone: Status;
}> = [
  { value: "all", label: "All", tone: "neutral" },
  { value: "running", label: "Running", tone: "running" },
  { value: "queued", label: "Queued", tone: "queued" },
  { value: "done", label: "Done", tone: "done" },
  { value: "failed", label: "Failed", tone: "failed" },
];

/** A `?state=` value, or "all" when it's missing or not a state. */
export function parseStateFilter(value: string | null): StateFilter {
  return STATE_FILTERS.some((option) => option.value === value)
    ? (value as StateFilter)
    : "all";
}

/** How many analyses are in each state (the filter chips' counts). */
export type StatusCounts = Record<StateFilter, number>;

export function countByState(jobs: readonly JobSummary[]): StatusCounts {
  const counts: StatusCounts = {
    all: jobs.length,
    queued: 0,
    running: 0,
    done: 0,
    failed: 0,
  };
  for (const job of jobs) counts[job.state] += 1;
  return counts;
}

/** The title, else the local file's name, else "VOD <id>". */
export function jobDisplayTitle(job: JobSummary): string {
  if (job.title && job.title.trim() !== "") return job.title;
  const fileName = localFileName(job.video_path);
  if (fileName) return fileName;
  return `VOD ${job.video_id}`;
}

export function hasActiveRender(job: JobSummary): boolean {
  return (
    job.exports.some((e) => e.state === "queued" || e.state === "running") ||
    job.highlights.some((h) => h.state === "queued" || h.state === "running")
  );
}

/** Whether polling should follow the job: it or one of its renders is still working. */
export function isJobOrRenderActive(job: JobSummary): boolean {
  if (job.state === "queued" || job.state === "running") return true;
  return hasActiveRender(job);
}

/** A render in progress blocks deleting its job; queued ones are cancelled with it (#187). */
export function hasRunningRender(job: JobSummary): boolean {
  return (
    job.exports.some((e) => e.state === "running") ||
    job.highlights.some((h) => h.state === "running")
  );
}

/**
 * Where a job opens: its job page, which shows the results once they're ready, the progress
 * while it runs and the error once it failed (#264). Linking there directly skips the old
 * `/jobs/<id>` redirect.
 */
export function jobHref(job: Pick<JobSummary, "job_id">): string {
  return `/jobs/${encodeURIComponent(job.job_id)}/results`;
}

/**
 * The channel's own page (its VODs on Twitch, tracking), or null without a known login. The
 * Channels page is Twitch's only: a YouTube channel has none (#376).
 */
export function channelPageHref(job: JobSummary): string | null {
  if (isYouTubeVideoId(job.video_id)) return null;
  const login = job.broadcaster_login?.trim();
  return login ? `/channels?channel=${encodeURIComponent(login)}` : null;
}

/**
 * Whether a job can be deleted now (§ 3.8): it finished or failed, and none of its renders is
 * rendering (queued renders are cancelled with it).
 */
export function isDeletable(job: JobSummary): boolean {
  return (
    (job.state === "done" || job.state === "failed") && !hasRunningRender(job)
  );
}

/** Why a failed job failed, in the server's words; null for any other job. */
export function failureReason(job: JobSummary): string | null {
  if (job.state !== "failed") return null;
  return job.error?.message?.trim() || "The analysis stopped with an error.";
}

/** How many rendered MP4s of `jobs` are still on disk (what "also delete" would remove). */
export function renderedFileCount(jobs: readonly JobSummary[]): number {
  return jobs.reduce(
    (sum, job) => sum + job.export_count + job.highlights_count,
    0,
  );
}

export interface DeleteOutcome {
  /** The jobs that are gone, in the order they were given (already-gone ones included). */
  deleted: string[];
  /** The jobs that weren't deleted, with the server's reason. */
  failed: Array<{ jobId: string; message: string }>;
  /**
   * Some delete didn't say which analyses went with it (a server from before whole-row
   * deletes): an older analysis of that VOD may now be its Library row, so reload the list.
   */
  mayRevealOlder: boolean;
  /**
   * Jobs that were already gone (`404 job_not_found`, e.g. deleted in another tab): counted as
   * deleted, but the list they came from is out of date.
   */
  alreadyGone: string[];
}

/** How many deletes run at once when clearing several analyses. */
const DELETE_CONCURRENCY = 3;

/**
 * Delete `jobIds` (§ 3.8), a few at a time. Never throws: each failure is reported with its
 * message (the server's, or `fallback` when it couldn't be reached). A job that is already
 * gone counts as deleted.
 *
 * A server that deletes a VOD's whole Library row answers with `deleted_job_ids` (every
 * analysis of that VOD); one that doesn't deletes only the job asked for, which can leave an
 * older analysis of the VOD as its row (`mayRevealOlder`).
 */
export async function deleteJobs(
  jobIds: readonly string[],
  {
    deleteExports = false,
    fallback,
    errorMessage,
  }: {
    deleteExports?: boolean;
    fallback: string;
    /** The message of a rejected delete, or null to use `fallback`. */
    errorMessage: (error: unknown) => string | null;
  },
): Promise<DeleteOutcome> {
  const api = getApiClient();
  const results = new Map<string, string | null>();
  const alreadyGone = new Set<string>();
  let mayRevealOlder = false;
  let next = 0;
  async function worker() {
    while (next < jobIds.length) {
      const jobId = jobIds[next++];
      try {
        const response = await api.deleteJob(jobId, { deleteExports });
        // `deleted_job_ids` lists every job of the row that went (§ 3.8); an older server
        // leaves it out, having deleted only this one.
        if (!Array.isArray(response?.deleted_job_ids)) mayRevealOlder = true;
        results.set(jobId, null);
      } catch (error) {
        if (
          error instanceof ApiRequestError &&
          error.error.code === "job_not_found"
        ) {
          alreadyGone.add(jobId);
          results.set(jobId, null);
        } else {
          results.set(jobId, errorMessage(error) ?? fallback);
        }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(DELETE_CONCURRENCY, jobIds.length) }, () =>
      worker(),
    ),
  );
  const outcome: DeleteOutcome = {
    deleted: [],
    failed: [],
    mayRevealOlder,
    alreadyGone: jobIds.filter((jobId) => alreadyGone.has(jobId)),
  };
  for (const jobId of jobIds) {
    const message = results.get(jobId);
    if (message === null) outcome.deleted.push(jobId);
    else outcome.failed.push({ jobId, message: message ?? fallback });
  }
  return outcome;
}

/**
 * A job's Library row (§ 3.7): its VOD, video source and analysis options. After a delete on a
 * server that removes only the job asked for, an older analysis with the same key takes its
 * place. (Uploads aren't told apart: their ID isn't on the summary.)
 */
export function libraryRowKey(job: JobSummary): string {
  const options = job.options as Partial<JobSummary["options"]> | undefined;
  return [
    job.video_id,
    job.video_path ?? "",
    options?.range_start_s ?? "",
    options?.range_end_s ?? "",
    options?.clip_length ?? "",
  ].join("|");
}

/**
 * A soft colour for a job's cover when it has no thumbnail: one hue per channel (else per
 * VOD), so a channel's placeholders match and differ from other channels'.
 */
export function coverHue(job: JobSummary): number {
  const key = job.broadcaster_id || job.broadcaster_login || job.video_id;
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
  }
  return hash % 360;
}

/**
 * How far along a running job is, 0–100: the server's overall estimate (#259), else the share
 * of stages finished plus the current stage's own fraction. Null before it has started a stage.
 */
export function jobPercent(progress: Progress | null): number | null {
  if (!progress) return null;
  if (progress.overall_fraction != null) {
    return Math.round(progress.overall_fraction * 100);
  }
  if (progress.stage_count <= 0) return null;
  const done =
    (progress.stage_index - 1 + (progress.stage_fraction ?? 0)) /
    progress.stage_count;
  return Math.round(Math.min(1, Math.max(0, done)) * 100);
}

/** The key of jobs whose channel isn't known (a local file before its metadata, a gone VOD). */
export const NO_CHANNEL = "none";

/** What starts a YouTube channel's key: Twitch logins and IDs never contain `:` (#376). */
export const YOUTUBE_CHANNEL_PREFIX = "yt:";

/**
 * Which channel a job belongs to: its broadcaster ID, else its login, else `NO_CHANNEL`. A
 * YouTube channel's key is `yt:` and its channel ID, so a YouTube handle that matches a Twitch
 * login is never the same channel (#376).
 */
export function channelKey(job: JobSummary): string {
  const id = job.broadcaster_id || job.broadcaster_login;
  if (!id) return NO_CHANNEL;
  return isYouTubeVideoId(job.video_id) ? `${YOUTUBE_CHANNEL_PREFIX}${id}` : id;
}

/**
 * The `?channel=` value that names a job's channel: a Twitch channel's login, a YouTube
 * channel's `yt:` key, or null when neither is known.
 */
export function channelParam(job: JobSummary): string | null {
  if (isYouTubeVideoId(job.video_id)) {
    const key = channelKey(job);
    return key === NO_CHANNEL ? null : key;
  }
  return job.broadcaster_login?.trim() || null;
}

/**
 * Whether a job is of the channel named by a `?channel=` value: a Twitch channel's login (any
 * case) or broadcaster ID, a YouTube channel's `yt:` key, or `NO_CHANNEL` for jobs without one.
 */
export function matchesChannel(job: JobSummary, value: string): boolean {
  if (value === NO_CHANNEL) return channelKey(job) === NO_CHANNEL;
  if (isYouTubeVideoId(job.video_id)) return channelKey(job) === value;
  return (
    job.broadcaster_id === value ||
    (job.broadcaster_login ?? "").toLowerCase() === value.toLowerCase()
  );
}

export interface ChannelGroup {
  key: string;
  /** The `?channel=` value: the login when known, else the key. */
  param: string;
  name: string;
  avatarUrl: string | null;
  /** The channel's page on the Channels screen, when its login is known. */
  href: string | null;
  /** Analyses of this channel. */
  count: number;
  /** The newest analysis's `created_at`, for ordering. */
  latestAt: string;
  /** Its analyses, in the order they were given (newest first). */
  jobs: JobSummary[];
}

export const UNKNOWN_CHANNEL_NAME = "Unknown channel";

/** A channel's display name from one of its jobs. */
export function channelName(job: JobSummary): string {
  return (
    job.broadcaster_display_name ||
    job.broadcaster_login ||
    UNKNOWN_CHANNEL_NAME
  );
}

/**
 * The channels of `jobs` with how many analyses each has, the most recently analyzed first;
 * jobs without a known channel come last as "Unknown channel".
 */
export function groupByChannel(jobs: readonly JobSummary[]): ChannelGroup[] {
  const groups = new Map<string, ChannelGroup>();
  for (const job of jobs) {
    const key = channelKey(job);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        key,
        param: channelParam(job) ?? key,
        name: key === NO_CHANNEL ? UNKNOWN_CHANNEL_NAME : channelName(job),
        avatarUrl: job.profile_image_url ?? null,
        href: key === NO_CHANNEL ? null : channelPageHref(job),
        count: 1,
        latestAt: job.created_at,
        jobs: [job],
      });
      continue;
    }
    group.count += 1;
    group.jobs.push(job);
    if (!group.href && key !== NO_CHANNEL) group.href = channelPageHref(job);
    // Name and avatar come from the newest job that has them.
    if (job.created_at > group.latestAt) {
      group.latestAt = job.created_at;
      if (key !== NO_CHANNEL) group.name = channelName(job);
      group.avatarUrl = job.profile_image_url ?? group.avatarUrl;
    } else if (!group.avatarUrl && job.profile_image_url) {
      group.avatarUrl = job.profile_image_url;
    }
    if (group.param === key) group.param = channelParam(job) ?? key;
  }
  return [...groups.values()].sort((a, b) => {
    if ((a.key === NO_CHANNEL) !== (b.key === NO_CHANNEL)) {
      return a.key === NO_CHANNEL ? 1 : -1;
    }
    return a.latestAt < b.latestAt ? 1 : a.latestAt > b.latestAt ? -1 : 0;
  });
}

/**
 * The server's `q` match (§ 3.7): a case-insensitive substring of the title, channel and VOD
 * ID joined by spaces, so a search can span the title and the channel.
 */
export function matchesQuery(job: JobSummary, query: string): boolean {
  if (!query) return true;
  return [job.title, job.broadcaster_display_name, job.video_id]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(query.toLowerCase());
}

/**
 * The jobs of a fully loaded library that a view shows: narrowed to a channel and search
 * text, then to a state; `counts` are per state before the state filter (the chips).
 */
export function filterJobs(
  jobs: readonly JobSummary[],
  {
    query,
    filter,
    channel,
  }: { query: string; filter: StateFilter; channel: string | null },
): { items: JobSummary[]; counts: StatusCounts } {
  const scoped = jobs.filter(
    (job) =>
      (channel === null || matchesChannel(job, channel)) &&
      matchesQuery(job, query),
  );
  return {
    items:
      filter === "all" ? scoped : scoped.filter((job) => job.state === filter),
    counts: countByState(scoped),
  };
}

/** A rough time left in words, for screen readers: "about 4 minutes left". */
function spokenEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return "less than a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"} left`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const hoursText = `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return rest === 0
    ? `about ${hoursText} left`
    : `about ${hoursText} ${rest} min left`;
}

/**
 * What a tile's cover shows, in words for screen readers: "Running, 56%, about 4 minutes
 * left", "Queued, 2nd in line", "Done", "Failed".
 */
export function spokenStatus(job: JobSummary): string {
  switch (job.state) {
    case "running": {
      const percent = jobPercent(job.progress);
      const eta =
        job.progress?.eta_s != null ? spokenEta(job.progress.eta_s) : "";
      return ["Running", percent === null ? null : `${percent}%`, eta]
        .filter(Boolean)
        .join(", ");
    }
    case "queued":
      return job.queue_position
        ? `Queued, ${ordinal(job.queue_position)} in line`
        : "Queued";
    case "failed":
      return job.error?.code === "interrupted" ? "Interrupted" : "Failed";
    default:
      return "Done";
  }
}

/** "1 analysis", "23 analyses". */
export function analysesLabel(count: number): string {
  return `${count} ${count === 1 ? "analysis" : "analyses"}`;
}

/** "1 VOD", "5 VODs". */
export function vodsLabel(count: number): string {
  return `${count} ${count === 1 ? "VOD" : "VODs"}`;
}

/** `/library` with the filter and channel as query parameters (`?state=running&channel=…`). */
export function libraryUrl({
  state,
  channel,
}: {
  state: StateFilter;
  channel: string | null;
}): string {
  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (channel) params.set("channel", channel);
  const query = params.toString();
  return query ? `/library?${query}` : "/library";
}

export const PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export interface JobPage {
  items: JobSummary[];
  total: number;
  nextCursor: string | null;
}

/** The first `count` matching jobs, newest first, in pages of up to 100. */
export async function loadPages(
  params: ListJobsParams,
  count: number,
): Promise<JobPage> {
  const items: JobSummary[] = [];
  let total: number;
  let nextCursor: string | null = null;
  do {
    const page = await getApiClient().listJobs({
      ...params,
      limit: Math.min(MAX_PAGE_SIZE, count - items.length),
      before: nextCursor ?? undefined,
    });
    items.push(...page.items);
    total = page.total;
    nextCursor = page.next_cursor;
  } while (nextCursor && items.length < count);
  return { items, total, nextCursor };
}

/** Every matching job, newest first: what grouping by channel needs. */
export async function loadAllJobs(
  params: ListJobsParams,
): Promise<JobSummary[]> {
  const items: JobSummary[] = [];
  let nextCursor: string | null = null;
  do {
    const page = await getApiClient().listJobs({
      ...params,
      limit: MAX_PAGE_SIZE,
      before: nextCursor ?? undefined,
    });
    items.push(...page.items);
    nextCursor = page.next_cursor;
  } while (nextCursor);
  return items;
}

/** How many analyses match `q` in each state: one `limit=1` request per chip, read for `total`. */
export async function loadStatusCounts(q: string): Promise<StatusCounts> {
  const api = getApiClient();
  const totals = await Promise.all(
    STATE_FILTERS.map(({ value }) =>
      api
        .listJobs({
          q: q || undefined,
          state: value === "all" ? undefined : value,
          limit: 1,
        })
        .then((page) => [value, page.total] as const),
    ),
  );
  return Object.fromEntries(totals) as StatusCounts;
}
