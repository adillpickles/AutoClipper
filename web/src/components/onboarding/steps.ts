// The welcome screen's steps (#355), in order. Each step draws its own body and buttons from an
// `OnboardingStepContext`; the screen draws the frame, the step dots and the close button.

import type { ComponentType } from "react";

import type { PreflightSetup } from "@/components/shell/use-preflight-setup";

export interface OnboardingStepContext {
  /** Go to the next step (the last step's `next` closes the screen). */
  next: () => void;
  /** Go back one step (no-op on the first). */
  back: () => void;
  /** Close the screen (remembered, so it doesn't open by itself again). */
  close: () => void;
  /** The setup checks and the one-click tool download, shared by every step. */
  preflight: PreflightSetup;
  /** The id the step's heading must carry (the dialog is labelled by it). */
  titleId: string;
}

export interface OnboardingStep {
  /** Stable id (`data-step` on the screen, tests). */
  id: string;
  /** Short name for the step dots' labels, e.g. "Tools". */
  label: string;
  /** The step's body and buttons. */
  Component: ComponentType<OnboardingStepContext>;
}
