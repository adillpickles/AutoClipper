/**
 * The legacy fallback for results saved before the API resolved a clip count (10 clips, PRD § 4).
 * Current analyses use the job's chosen or automatic count (`@/lib/clip-count`).
 */
export const TOP_CLIPS = 10;
