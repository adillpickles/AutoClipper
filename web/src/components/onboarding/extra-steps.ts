// Optional steps (#355) show just before "That's it.", in this order. It's empty on purpose: a
// new one is added to this list and nothing else in the welcome screen needs to change:
//
//   { id: "ai", Component: AiHelperStep }
//
// `StepFrame` in `./step-frame` gives it the same look as the built-in steps. Give it a quiet
// "Skip", since every optional step is optional.

import type { OnboardingStep } from "./steps";

export const EXTRA_ONBOARDING_STEPS: readonly OnboardingStep[] = [];
