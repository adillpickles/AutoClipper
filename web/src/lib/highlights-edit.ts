// Client-only links for the highlights dialog's trip to the clip editor: the editor opens on
// the picked moments in play order and returns to the results with the highlights dialog open.

/** The clip editor route for one picked moment, carrying the picked list (duplicates kept). */
export function highlightsEditHref(
  jobId: string,
  candidateId: string,
  picked: readonly string[],
): string {
  const params = new URLSearchParams({
    from: "highlights",
    clips: picked.join(","),
  });
  return `/jobs/${encodeURIComponent(jobId)}/results/${encodeURIComponent(candidateId)}?${params.toString()}`;
}

/** The results route that reopens the highlights dialog after editing clips. */
export function highlightsReturnHref(jobId: string): string {
  return `/jobs/${encodeURIComponent(jobId)}/results?highlights=1`;
}

/** The picked moment IDs from the editor's `clips` query, as a list in its order. */
export function pickedClipsFromParam(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split(",").filter((id) => id.length > 0);
}
