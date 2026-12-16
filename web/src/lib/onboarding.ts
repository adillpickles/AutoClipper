// First-run onboarding (#355): the welcome screen a fresh install of the app shows once. It
// shows only against a real backend (`job_runner: "pipeline"`), never in the browser mock, the
// sample (#347) or a `--jobs mock` server, and only while the library is empty, so a browser
// profile that lost its storage (the app's port changed, say) doesn't bring it back for someone
// who already uses the app. Settings → Help → "Show the welcome screen again" reopens it.

import { isMockMode, isSampleMode } from "@/lib/api/mode";
import type { Health } from "@/lib/api/types";

/** Where the browser remembers that the welcome screen was closed. */
export const ONBOARDING_STORAGE_KEY = "autoclipper.onboarding";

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

/** Remember that the welcome screen was closed, so it doesn't show by itself again. */
export function markOnboardingDone(): void {
  try {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "done");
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
