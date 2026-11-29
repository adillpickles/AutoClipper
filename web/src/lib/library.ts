// The Library's logic that doesn't need React: what a job is called, where it opens, how far
// along it is, how jobs group by channel, and the list and count requests (§ 3.7).

import { ordinal } from "@/components/ui/progress-pill";
import type { Status } from "@/components/ui/status";
import { getApiClient } from "@/lib/api/client";
import type {
  JobSummary,
  ListJobsParams,
  Progress,
  State,
} from "@/lib/api/types";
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
 * Where a job opens: its results once they're on disk, otherwise its job page (progress while
 * it runs, the error once it failed).
 */
export function jobHref(job: JobSummary): string {
  return job.state === "done" && job.result_available
    ? `/jobs/${job.job_id}/results`
    : `/jobs/${job.job_id}`;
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

/** Which channel a job belongs to: its broadcaster ID, else its login, else `NO_CHANNEL`. */
export function channelKey(job: JobSummary): string {
  return job.broadcaster_id || job.broadcaster_login || NO_CHANNEL;
}

/**
 * Whether a job is of the channel named by a `?channel=` value: its login (any case), its
 * broadcaster ID, or `NO_CHANNEL` for jobs without one.
 */
export function matchesChannel(job: JobSummary, value: string): boolean {
  if (value === NO_CHANNEL) return channelKey(job) === NO_CHANNEL;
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
  /** Analyses of this channel. */
  count: number;
  /** The newest analysis's `created_at`, for ordering. */
  latestAt: string;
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
        param: job.broadcaster_login || key,
        name: key === NO_CHANNEL ? UNKNOWN_CHANNEL_NAME : channelName(job),
        avatarUrl: job.profile_image_url ?? null,
        count: 1,
        latestAt: job.created_at,
      });
      continue;
    }
    group.count += 1;
    // Name and avatar come from the newest job that has them.
    if (job.created_at > group.latestAt) {
      group.latestAt = job.created_at;
      if (key !== NO_CHANNEL) group.name = channelName(job);
      group.avatarUrl = job.profile_image_url ?? group.avatarUrl;
    } else if (!group.avatarUrl && job.profile_image_url) {
      group.avatarUrl = job.profile_image_url;
    }
    if (group.param === key && job.broadcaster_login) {
      group.param = job.broadcaster_login;
    }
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
