// How many analyses this tab has started from the setup page (#263). The start page keys its
// composer on it: Next keeps the start page in a hidden <Activity> while the user is elsewhere,
// so without this the link, file and path of the last analysis would still be filled in when the
// user comes back for the next one.

import { useSyncExternalStore } from "react";

let started = 0;
const listeners = new Set<() => void>();

/** Call once a job was created from the setup page. */
export function noteAnalysisStarted(): void {
  started += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The number of analyses started in this tab; changes after each one. */
export function useAnalysesStarted(): number {
  return useSyncExternalStore(
    subscribe,
    () => started,
    () => 0,
  );
}
