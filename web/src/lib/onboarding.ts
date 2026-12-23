// First-run onboarding (#355): the welcome screen a fresh install of the app shows once. It
// shows only against a real backend (`job_runner: "pipeline"`), never in the browser mock, the
// sample (#347) or a `--jobs mock` server, and only while the library is empty, so a browser
// profile that lost its storage (the app's port changed, say) doesn't bring it back for someone
// who already uses the app. Settings → Help → "Show the welcome screen again" reopens it.

import { isMockMode, isSampleMode } from "@/lib/api/mode";
import type { Health } from "@/lib/api/types";

/** Where the browser remembers that the welcome screen was closed. */
export const ONBOARDING_STORAGE_KEY = "autoclipper.onboarding";

/**
 * Where AutoClipper's window leaves word of the welcome it played while it was downloading:
 * "intro" (watched) or "skipped". Read here and nowhere else, so it survives a reload and never
 * leaves this browser; removed once the welcome screen is over.
 */
export const FIRST_RUN_STORAGE_KEY = "autoclipper.first-run";

/** What happened to the welcome before the app opened, or null when there was none. */
export type WelcomeSeen = "intro" | "skipped" | null;

/** Fired on `window` to open the welcome screen again (Settings → Help). */
export const ONBOARDING_OPEN_EVENT = "autoclipper:onboarding";

/** Whether the welcome screen was closed before (read failures count as not yet). */
export function onboardingDone(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_STORAGE_KEY) === "done";
  } catch {
    return false;
  }
}

/** What AutoClipper's window played before the app opened. */
export function welcomeSeen(): WelcomeSeen {
  try {
    const value = window.localStorage.getItem(FIRST_RUN_STORAGE_KEY);
    return value === "intro" || value === "skipped" ? value : null;
  } catch {
    return null;
  }
}

/** Remember that the welcome screen was closed, so it doesn't show by itself again. */
export function markOnboardingDone(): void {
  try {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "done");
    window.localStorage.removeItem(FIRST_RUN_STORAGE_KEY);
  } catch {
    // Storage blocked: it may show again next time, which is harmless.
  }
}

/** Open the welcome screen again, from the start. */
export function openOnboarding(): void {
  window.dispatchEvent(new CustomEvent(ONBOARDING_OPEN_EVENT));
}

/** Whether the app talks to a server that could have the welcome screen (not mock or sample). */
export function onboardingPossible(): boolean {
  return !isMockMode() && !isSampleMode();
}

/** Whether this server is one the welcome screen is for: real analysis, not mock scenarios. */
export function onboardingAvailable(
  health: Pick<Health, "job_runner">,
): boolean {
  return onboardingPossible() && health.job_runner === "pipeline";
}

/** Whether the welcome screen opens by itself: a real server, never closed, nothing analyzed. */
export function shouldAutoShowOnboarding({
  health,
  libraryTotal,
  done = onboardingDone(),
}: {
  health: Pick<Health, "job_runner">;
  libraryTotal: number;
  done?: boolean;
}): boolean {
  return !done && libraryTotal === 0 && onboardingAvailable(health);
}

/**
 * Runs in <head> before the first paint (see app/layout.tsx): while the welcome screen may still
 * open on Home, the page stays behind the plain background, so it never flashes by first.
 * `showPage` takes the cover off; globals.css does by itself if nothing else could.
 */
export const FIRST_RUN_COVER_SCRIPT = `try{if(location.pathname==="/"&&localStorage.getItem(${JSON.stringify(
  ONBOARDING_STORAGE_KEY,
)})!=="done")document.documentElement.dataset.firstRun=""}catch(e){}`;

/** Take the cover off the page: the welcome screen is up, or isn't going to be. */
export function showPage(): void {
  delete document.documentElement.dataset.firstRun;
}
