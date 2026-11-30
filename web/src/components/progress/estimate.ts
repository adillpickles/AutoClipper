// The time-left line of the progress view (#307). `eta_s` is an estimate (api-contract.md
// § 3.4): the server refines it every time the job is read, so it can drift up and down by a
// few seconds between polls, and grow when a download runs slower than expected. The view
// shows it rounded ("About 4 min left"), follows it down at once, and shows a longer estimate
// only when it has grown a lot and stayed there for a few polls.

import { useState } from "react";

/** How many polls in a row must agree before a longer estimate is shown. */
export const CONFIRM_READINGS = 3;

/** "Less than a minute left", "About 4 min left", "About 25 min left", "About 1 h 15 min left". */
export function formatEstimate(seconds: number): string {
  if (seconds < 45) return "Less than a minute left";
  if (seconds < 90) return "About a minute left";
  const minutes = seconds / 60;
  if (minutes < 9.5) return `About ${Math.round(minutes)} min left`;
  if (minutes < 57.5) return `About ${Math.round(minutes / 5) * 5} min left`;
  const quarters = Math.round(minutes / 15);
  const hours = Math.floor(quarters / 4);
  const rest = (quarters % 4) * 15;
  return rest === 0
    ? `About ${hours} h left`
    : `About ${hours} h ${rest} min left`;
}

export interface SteadyEstimate {
  /** The seconds left the view shows, or null for no estimate. */
  shownS: number | null;
  /** Polls in a row that asked for a much longer estimate than the one shown. */
  pending: number;
}

export const NO_ESTIMATE: SteadyEstimate = { shownS: null, pending: 0 };

/** Whether `next` seconds is enough longer than `shown` to be worth saying. */
function grewALot(shown: number, next: number): boolean {
  return (
    next >= shown * 1.25 &&
    next - shown >= 60 &&
    formatEstimate(next) !== formatEstimate(shown)
  );
}

/**
 * The estimate to show after one more poll reported `etaS` seconds left: lower estimates are
 * taken at once, a small rise is ignored, and a large one only after `CONFIRM_READINGS` polls
 * in a row report it. No estimate hides the line.
 */
export function steadyEstimate(
  previous: SteadyEstimate,
  etaS: number | null | undefined,
): SteadyEstimate {
  if (
    etaS === null ||
    etaS === undefined ||
    !Number.isFinite(etaS) ||
    etaS < 0
  ) {
    return NO_ESTIMATE;
  }
  const shown = previous.shownS;
  if (shown === null || etaS <= shown) return { shownS: etaS, pending: 0 };
  if (!grewALot(shown, etaS)) return { shownS: shown, pending: 0 };
  const pending = previous.pending + 1;
  return pending >= CONFIRM_READINGS
    ? { shownS: etaS, pending: 0 }
    : { shownS: shown, pending };
}

/**
 * The steady estimate for a job's `eta_s`. `reading` changes once per poll (the job object the
 * poll returned), so a re-render for another reason doesn't count as a poll.
 */
export function useSteadyEstimate(
  etaS: number | null | undefined,
  reading: unknown,
): number | null {
  const [state, setState] = useState(() => ({
    reading,
    ...steadyEstimate(NO_ESTIMATE, etaS),
  }));
  if (state.reading !== reading) {
    // A new poll: work out the next estimate while rendering, as React suggests for state that
    // follows a prop (no effect, no extra frame with the old line).
    const next = { reading, ...steadyEstimate(state, etaS) };
    setState(next);
    return next.shownS;
  }
  return state.shownS;
}
