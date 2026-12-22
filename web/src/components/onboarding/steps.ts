// The welcome screen's steps (#355), one full-window screen each. A step draws its own words and
// buttons from an `OnboardingStepContext`; the window draws the backdrop, the way out and the
// download line, and decides which step comes next.

import type { ComponentType } from "react";

import type { PreflightSetup } from "@/components/shell/use-preflight-setup";
import type { ChannelVodsResponse } from "@/lib/api/types";

/** The streamer added on the way through. */
export interface AddedStreamer {
  /** The channel's key on the Channels page. */
  login: string;
  /** Its listing, or null when it was tracked before (the step lists it again). */
  data: ChannelVodsResponse | null;
  /** Whether this screen added it, so "Someone else" may take it off again. */
  added: boolean;
}

export interface OnboardingStepContext {
  /** Go to the next step. */
  next: () => void;
  /** Go back one step, or null when there's nothing to go back to. */
  back: (() => void) | null;
  /** Go on with working Twitch keys: to the streamer who needed them, if there is one. */
  keysSaved: () => void;
  /** The setup checks and the one-click tool download, shared by every step. */
  preflight: PreflightSetup;
  /** The id the step's heading must carry (the window is labelled by it). */
  titleId: string;
  streamer: AddedStreamer | null;
  setStreamer: (streamer: AddedStreamer | null) => void;
  /** A Twitch channel that couldn't be looked up yet: it needs the Twitch keys first. */
  waitingChannel: string;
  /** Ask for the Twitch keys, then look `channel` up again. */
  askForKeys: (channel: string) => void;
}

export interface OnboardingStep {
  /** Stable id (`data-step` on the window, tests). */
  id: string;
  /** The step's words and buttons. */
  Component: ComponentType<OnboardingStepContext>;
}
