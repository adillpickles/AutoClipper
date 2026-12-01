// `GET /vods/lookup` (contract § 3.10) with a short memory, so the setup page opens instantly
// with what the start page just looked up. Only successes are kept: a failed lookup is asked
// again, since credentials or Twitch may be back. Creating, re-analyzing or deleting a job
// forgets them all, since `existing_job_id` ("Analyzed before") may have changed.

import { getApiClient } from "@/lib/api/client";
import { onJobsChanged } from "@/lib/api/events";
import type { VodInfo } from "@/lib/api/types";

/**
 * How long a lookup stays fresh: long enough to carry the start page's lookup to the setup
 * page, short enough that `existing_job_id` (which changes once a job finishes) stays current.
 */
const FRESH_MS = 15_000;

const cache = new Map<string, { info: VodInfo; at: number }>();

if (typeof window !== "undefined") onJobsChanged(() => cache.clear());

/** The cached lookup of `videoId` if it's fresh, else null. */
export function cachedVodInfo(videoId: string): VodInfo | null {
  const hit = cache.get(videoId);
  if (!hit || Date.now() - hit.at > FRESH_MS) return null;
  return hit.info;
}

/** Look up the VOD with `videoId`, from the cache when it's fresh (`fresh` skips the cache). */
export async function lookupVod(
  videoId: string,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<VodInfo> {
  const hit = fresh ? null : cachedVodInfo(videoId);
  if (hit) return hit;
  const info = await getApiClient().lookupVod(videoId);
  cache.set(info.video_id, { info, at: Date.now() });
  return info;
}

/** Forget every cached lookup (tests). */
export function clearVodLookups(): void {
  cache.clear();
}

/** Lookup error codes that mean the link itself is wrong, not the server or Twitch. */
export const LINK_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_vod_link",
  "vod_unavailable",
  "vod_not_found",
  "vod_unsupported",
]);
