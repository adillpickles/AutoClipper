// Auto-saving the profile list: every edit shows at once, and the whole list goes to the server
// with `PUT /profiles` once the edits pause (or at once, for list changes like a new profile).
// One save runs at a time; a failed save keeps the edits and can be retried.

import { ApiRequestError } from "@/lib/api/client";
import type { ProfileSettings } from "@/lib/api/types";
import { saveProfiles } from "@/lib/profiles";

/** How long edits must pause before they're saved. */
export const PROFILE_SAVE_DELAY_MS = 600;

export type SaveStatus =
  | { kind: "idle" }
  /** Edits waiting for the pause. */
  | { kind: "pending" }
  | { kind: "saving" }
  | { kind: "saved"; at: number }
  | { kind: "failed"; message: string };

export interface AutosaveListener {
  settings: (settings: ProfileSettings) => void;
  status: (status: SaveStatus) => void;
}

function failureMessage(error: unknown): string {
  return error instanceof ApiRequestError
    ? error.error.message
    : "Can't reach the server.";
}

/** Edits a save couldn't keep after Settings was left, and why. */
export interface UnsavedProfiles {
  settings: ProfileSettings;
  message: string;
}

/**
 * Edits the save on leaving Settings failed to keep. They stay in this tab (a reload drops them)
 * and come back, with the failure line and Try again, the next time Settings opens.
 */
let leftUnsaved: UnsavedProfiles | null = null;

/** The edits left unsaved when Settings was last left, once; null if there are none. */
export function takeUnsavedProfiles(): UnsavedProfiles | null {
  const unsaved = leftUnsaved;
  leftUnsaved = null;
  return unsaved;
}

/**
 * Holds the latest profile list and saves it. `edit` applies a change and schedules a save;
 * `flush` saves now. Created once per settings page; the listener mirrors it into React state.
 * `detach` (leaving the page) saves what's waiting, and keeps it for the next visit if that fails.
 */
export class ProfileAutosaver {
  private latest: ProfileSettings;
  private savedJson: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving = false;
  private again = false;
  /** Settings was left: nobody sees the status any more. */
  private left = false;

  constructor(
    initial: ProfileSettings,
    private readonly listener: AutosaveListener,
    private readonly save: (
      settings: ProfileSettings,
    ) => Promise<ProfileSettings> = saveProfiles,
    private readonly delayMs: number = PROFILE_SAVE_DELAY_MS,
  ) {
    this.latest = initial;
    this.savedJson = JSON.stringify(initial);
  }

  get current(): ProfileSettings {
    return this.latest;
  }

  /**
   * Start from edits a previous visit couldn't save (`takeUnsavedProfiles`): they show, and stay
   * unsaved until the next edit or Try again. Call before the first render; the listener isn't told.
   */
  restore(edited: ProfileSettings): void {
    this.latest = edited;
  }

  get dirty(): boolean {
    return JSON.stringify(this.latest) !== this.savedJson;
  }

  /** Apply `change` to the latest list and save it after the pause, or now with `now`. */
  edit(
    change: (settings: ProfileSettings) => ProfileSettings,
    { now = false }: { now?: boolean } = {},
  ): void {
    const next = change(this.latest);
    if (next === this.latest) return;
    this.latest = next;
    this.listener.settings(next);
    if (!this.saving) this.listener.status({ kind: "pending" });
    this.cancelTimer();
    if (now) void this.flush();
    else this.timer = setTimeout(() => void this.flush(), this.delayMs);
  }

  /** Save the latest list now (after the save in flight, if there is one). */
  async flush(): Promise<void> {
    this.cancelTimer();
    if (this.saving) {
      this.again = true;
      return;
    }
    if (!this.dirty) {
      this.listener.status({ kind: "idle" });
      return;
    }
    const body = this.latest;
    this.saving = true;
    this.listener.status({ kind: "saving" });
    let failed = false;
    try {
      const saved = await this.save(body);
      this.savedJson = JSON.stringify(saved);
      // Show what the server kept (trimmed names), unless newer edits are waiting.
      if (this.latest === body) {
        this.latest = saved;
        this.listener.settings(saved);
      }
      if (this.left && !this.dirty) leftUnsaved = null;
    } catch (error) {
      failed = true;
      const message = failureMessage(error);
      this.listener.status({ kind: "failed", message });
      if (this.left) leftUnsaved = { settings: this.latest, message };
    } finally {
      this.saving = false;
    }
    if (this.again) {
      this.again = false;
      void this.flush();
    } else if (!failed) {
      this.listener.status(
        this.dirty ? { kind: "pending" } : { kind: "saved", at: Date.now() },
      );
    }
  }

  /**
   * Save anything waiting now instead of after the pause (the tab is hidden or the page is
   * unloading). A save already in flight is followed by one with the latest edits.
   */
  saveWaiting(): void {
    if (this.timer !== null || (this.dirty && !this.saving)) void this.flush();
  }

  /** The page shows this saver again (mounting; React may detach and attach it in development). */
  attach(): void {
    this.left = false;
  }

  /**
   * Leaving Settings: save anything waiting now. If that save fails, the edits are kept for the
   * next visit (`takeUnsavedProfiles`), since nothing here can show the failure any more.
   */
  detach(): void {
    this.left = true;
    this.saveWaiting();
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
