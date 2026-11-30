// The URL patterns of the pages the e2e specs wait for.

/** A job's results, which also show its progress while it runs (`/jobs/<id>` redirects here). */
export const RESULTS_URL = /\/jobs\/[^/]+\/results$/;
export const EDITOR_URL = /\/jobs\/[^/]+\/results\/[^/]+$/;
/** The setup page between the start page and the analysis. */
export const SETUP_URL = /\/new\?/;
/** The library with the job just created outlined. */
export const LIBRARY_HIGHLIGHT_URL = /\/library\?highlight=[^&]+/;
