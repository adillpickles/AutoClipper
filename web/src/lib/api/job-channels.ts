/**
 * Which channel a Library job belongs to, the server's `channel` filter and its channel list
 * (§ 3.7, § 3.7a, #283), for the mock and sample clients and the Library itself. The server
 * does the same in `autoclipper.api.service`.
 */

import type {
  JobChannel,
  JobChannelsResponse,
  JobSummary,
} from "@/lib/api/types";

/** The key, and the `channel` value, of jobs whose channel isn't known yet. */
export const NO_CHANNEL = "none";

/** What starts a YouTube channel's key: Twitch logins and IDs never contain `:` (#376). */
export const YOUTUBE_CHANNEL_PREFIX = "yt:";

/** The most analyses per channel `GET /jobs/channels` includes. */
export const MAX_JOBS_PER_CHANNEL = 20;

type ChannelFields = Pick<
  JobSummary,
  "video_id" | "broadcaster_id" | "broadcaster_login"
>;

/** Whether a job analyzes a YouTube video (`yt-<11 characters>`, #376), not a Twitch VOD. */
export function isYouTubeJob(job: Pick<JobSummary, "video_id">): boolean {
  return /^yt-[A-Za-z0-9_-]{11}$/.test(job.video_id);
}

/**
 * Which channel a job belongs to: its broadcaster ID, else its login, else `NO_CHANNEL`. A
 * YouTube channel's key is `yt:` and its channel ID, so a YouTube handle that matches a Twitch
 * login is never the same channel.
 */
export function channelKey(job: ChannelFields): string {
  const id = job.broadcaster_id || job.broadcaster_login;
  if (!id) return NO_CHANNEL;
  return isYouTubeJob(job) ? `${YOUTUBE_CHANNEL_PREFIX}${id}` : id;
}

/**
 * Whether a job is of the channel a `channel` value names: a Twitch channel's login (any case)
 * or broadcaster ID, a YouTube channel's `yt:` key, or `NO_CHANNEL` for jobs without one.
 */
export function matchesChannel(job: ChannelFields, value: string): boolean {
  if (value === NO_CHANNEL) return channelKey(job) === NO_CHANNEL;
  if (isYouTubeJob(job)) return channelKey(job) === value;
  return (
    job.broadcaster_id === value ||
    (job.broadcaster_login ?? "").toLowerCase() === value.toLowerCase()
  );
}

/**
 * `GET /jobs/channels` from the Library rows it covers, newest first: one entry per channel,
 * the one with the newest row first and `NO_CHANNEL` last, each with its newest
 * `jobsPerChannel` rows. A Twitch row known only by its login joins its ID's channel.
 */
export function jobChannels(
  rows: readonly JobSummary[],
  jobsPerChannel: number,
): JobChannelsResponse {
  const idsByLogin = new Map<string, string>();
  for (const row of rows) {
    if (row.broadcaster_id && row.broadcaster_login && !isYouTubeJob(row)) {
      const login = row.broadcaster_login.toLowerCase();
      if (!idsByLogin.has(login)) idsByLogin.set(login, row.broadcaster_id);
    }
  }
  const groups = new Map<string, JobSummary[]>();
  for (const row of rows) {
    let key = channelKey(row);
    if (!row.broadcaster_id && row.broadcaster_login && !isYouTubeJob(row)) {
      key = idsByLogin.get(row.broadcaster_login.toLowerCase()) ?? key;
    }
    const members = groups.get(key);
    if (members) members.push(row);
    else groups.set(key, [row]);
  }
  const items = [...groups].map(([key, members]): JobChannel => {
    const newest = (field: (row: JobSummary) => string | null | undefined) =>
      members.map(field).find((value) => !!value) ?? null;
    const login = newest((row) => row.broadcaster_login);
    const plain = key === NO_CHANNEL || key.startsWith(YOUTUBE_CHANNEL_PREFIX);
    return {
      key,
      channel: plain || !login ? key : login,
      broadcaster_id: newest((row) => row.broadcaster_id),
      broadcaster_login: login,
      broadcaster_display_name: newest((row) => row.broadcaster_display_name),
      profile_image_url: newest((row) => row.profile_image_url),
      vod_count: members.length,
      latest_created_at: members[0].created_at,
      jobs: members.slice(0, jobsPerChannel),
    };
  });
  // Stable: the unknown channel last, the rest as they came (newest row first).
  items.sort(
    (a, b) => Number(a.key === NO_CHANNEL) - Number(b.key === NO_CHANNEL),
  );
  return { items, total: rows.length };
}
