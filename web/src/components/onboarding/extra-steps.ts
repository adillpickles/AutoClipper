// ─── Extension point: optional steps (#355) ──────────────────────────────────────────────────
//
// Steps listed here show after "Connect Twitch" and before "Make your first clips", in this
// order. It's empty on purpose.
//
// OPTIONAL AI STEP GOES HERE. The opt-in AI helper (the user's own API key) adds its step to
// this list and nothing else in the welcome screen needs to change:
//
//   import { AiHelperStep } from "@/components/ai/onboarding-step";
//   export const EXTRA_ONBOARDING_STEPS = [
//     { id: "ai", label: "AI helper", Component: AiHelperStep },
//   ];
//
// A step gets `OnboardingStepContext` (`next`, `back`, `close`, `preflight`, `titleId`), must put
// `titleId` on its heading, and should always offer a way past it ("Skip for now"), since every
// optional step is optional. `StepFrame` and `StepActions` in `./step-frame` give it the same
// look as the built-in steps.

import type { OnboardingStep } from "./steps";

export const EXTRA_ONBOARDING_STEPS: readonly OnboardingStep[] = [];
