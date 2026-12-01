// The URL patterns of the pages the e2e specs wait for.

/** A job's results, which also show its progress while it runs (`/jobs/<id>` redirects here). */
export const RESULTS_URL = /\/jobs\/[^/]+\/results$/;
export const EDITOR_URL = /\/jobs\/[^/]+\/results\/[^/]+$/;
/** The setup page between the start page and the analysis. */
export const SETUP_URL = /\/new\?/;
/**
 * Where "Find moments" lands. Since #306 that's the new job's page (`/jobs/<id>/results`);
 * before, it was the library with the job outlined (`/library?highlight=<id>`). Both match, so
 * specs written for the library keep working; `highlightedJobId` (flows.ts) reads either.
 */
export const LIBRARY_HIGHLIGHT_URL =
  /\/library\?highlight=[^&]+|\/jobs\/[^/?]+\/results$/;
