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
    : "Couldn't reach the server.";
}

/**
 * Holds the latest profile list and saves it. `edit` applies a change and schedules a save;
 * `flush` saves now. Created once per settings page; the listener mirrors it into React state.
 */
export class ProfileAutosaver {
  private latest: ProfileSettings;
  private savedJson: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving = false;
  private again = false;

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
    } catch (error) {
      failed = true;
      this.listener.status({ kind: "failed", message: failureMessage(error) });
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

  /** Stop waiting: save anything unsaved now (leaving the page). */
  dispose(): void {
    if (this.timer !== null || (this.dirty && !this.saving)) void this.flush();
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
