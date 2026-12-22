"use client";

// The welcome screen (#355): a short, step-by-step dialog a fresh install shows once (see
// `@/lib/onboarding` for when). Closing it any way (the last step, "Skip setup", the X or
// Escape) is remembered; Settings → Help → "Show the welcome screen again" reopens it.

import { useEffect, useId, useRef, useState } from "react";

import {
  PREFLIGHT_CHANGED_EVENT,
  usePreflightSetup,
} from "@/components/shell/use-preflight-setup";
import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { CloseIcon } from "@/components/ui/icons";
import { getApiClient } from "@/lib/api/client";
import {
  markOnboardingDone,
  ONBOARDING_OPEN_EVENT,
  onboardingPossible,
  shouldAutoShowOnboarding,
} from "@/lib/onboarding";

import {
  FIRST_CLIPS_STEP,
  TOOLS_STEP,
  TWITCH_STEP,
  WELCOME_STEP,
} from "./builtin-steps";
import { EXTRA_ONBOARDING_STEPS } from "./extra-steps";
import type { OnboardingStep } from "./steps";

/** Every step, in order: optional steps (`./extra-steps`) go before the last one. */
export function onboardingSteps(
  extra: readonly OnboardingStep[] = EXTRA_ONBOARDING_STEPS,
): readonly OnboardingStep[] {
  return [WELCOME_STEP, TOOLS_STEP, TWITCH_STEP, ...extra, FIRST_CLIPS_STEP];
}

/** The dots above the step: where you are, out of how many. */
function StepDots({
  steps,
  index,
}: {
  steps: readonly OnboardingStep[];
  index: number;
}) {
  return (
    <ol aria-label="Setup steps" className="flex items-center gap-1.5">
      {steps.map((step, i) => (
        <li
          key={step.id}
          aria-current={i === index ? "step" : undefined}
          className={`h-1.5 rounded-pill transition-all duration-300 ${
            i === index
              ? "w-6 bg-accent"
              : i < index
                ? "w-1.5 bg-accent/60"
                : "w-1.5 bg-surface-elevated"
          }`}
        >
          <span className="sr-only">
            {`Step ${i + 1} of ${steps.length}: ${step.label}`}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The welcome screen itself. */
export function Onboarding({
  onClose,
  steps = onboardingSteps(),
}: {
  onClose: () => void;
  steps?: readonly OnboardingStep[];
}) {
  const titleId = useId();
  const [index, setIndex] = useState(0);
  const preflight = usePreflightSetup();
  const step = steps[Math.min(index, steps.length - 1)];
  const { Component } = step;
  const previousStepRef = useRef(step.id);

  // Changing steps unmounts the clicked button, so move focus to the new step heading instead
  // of letting it fall back to <body>.
  useEffect(() => {
    if (previousStepRef.current === step.id) return;
    previousStepRef.current = step.id;
    const heading = document.getElementById(titleId);
    if (!heading) return;
    if (!heading.hasAttribute("tabindex")) {
      heading.setAttribute("tabindex", "-1");
    }
    heading.focus({ preventScroll: true });
  }, [step.id, titleId]);

  const close = () => onClose();
  const next = () => {
    if (index >= steps.length - 1) close();
    else setIndex(index + 1);
  };
  const back = () => setIndex(Math.max(0, index - 1));

  return (
    <Dialog labelledBy={titleId} onClose={close} size="lg">
      <div
        className="flex min-h-0 flex-col gap-5 overflow-y-auto p-5 sm:p-6"
        data-testid="onboarding"
        data-step={step.id}
      >
        <div className="flex items-center justify-between gap-3">
          <StepDots steps={steps} index={index} />
          <IconButton label="Close" tooltip={false} onClick={close}>
            <CloseIcon className="size-4" />
          </IconButton>
        </div>
        {/* Keyed, so each step starts fresh and plays its own entrance. */}
        <div key={step.id} className="motion-safe:animate-rise-in">
          <Component
            next={next}
            back={back}
            close={close}
            preflight={preflight}
            titleId={titleId}
          />
        </div>
      </div>
    </Dialog>
  );
}

/**
 * Opens the welcome screen by itself on a fresh install, and again when Settings asks. Lives in
 * the app shell; renders nothing in the browser mock or the sample.
 */
export function OnboardingLayer() {
  // Each opening gets a new key, so it starts from the first step.
  const [session, setSession] = useState<number | null>(null);
  const nextSessionRef = useRef(0);

  useEffect(() => {
    if (!onboardingPossible()) return;
    let cancelled = false;
    const api = getApiClient();
    const open = () => {
      nextSessionRef.current += 1;
      setSession(nextSessionRef.current);
    };
    Promise.all([api.getHealth(), api.listJobs({ limit: 1 })])
      .then(([health, library]) => {
        if (
          !cancelled &&
          shouldAutoShowOnboarding({ health, libraryTotal: library.total })
        ) {
          setSession((current) => {
            if (current !== null) return current;
            nextSessionRef.current += 1;
            return nextSessionRef.current;
          });
        }
      })
      .catch(() => {
        // The server is down or old: the pages say so; the welcome screen just doesn't open.
      });
    window.addEventListener(ONBOARDING_OPEN_EVENT, open);
    return () => {
      cancelled = true;
      window.removeEventListener(ONBOARDING_OPEN_EVENT, open);
    };
  }, []);

  if (session === null) return null;
  return (
    <Onboarding
      key={session}
      onClose={() => {
        markOnboardingDone();
        setSession(null);
        // Tools or keys may have changed: the top bar's setup status checks again.
        window.dispatchEvent(new Event(PREFLIGHT_CHANGED_EVENT));
      }}
    />
  );
}
