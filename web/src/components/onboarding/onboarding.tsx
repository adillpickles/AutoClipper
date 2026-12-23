"use client";

// The welcome screen (#355): the whole window, one idea per screen, shown once on a fresh
// install (see `@/lib/onboarding` for when). In AutoClipper's own window the greeting was
// already said while it downloaded (packaging/setup.html), so this carries on from there with
// the same light and type. Leaving it any way is remembered; Settings → Help → "Show the welcome
// screen again" plays it from the start.

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { channelHref } from "@/components/channels/tracked-channels-bar";
import {
  PREFLIGHT_CHANGED_EVENT,
  usePreflightSetup,
} from "@/components/shell/use-preflight-setup";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { getApiClient } from "@/lib/api/client";
import { requestLinkFocus } from "@/lib/link-focus";
import {
  markOnboardingDone,
  ONBOARDING_OPEN_EVENT,
  onboardingPossible,
  shouldAutoShowOnboarding,
  showPage,
  welcomeSeen,
  type WelcomeSeen,
} from "@/lib/onboarding";

import {
  DONE_STEP,
  STREAMER_STEP,
  TOOLS_STEP,
  TWITCH_STEP,
} from "./builtin-steps";
import { DownloadLine } from "./download-line";
import { EXTRA_ONBOARDING_STEPS } from "./extra-steps";
import { Greeting } from "./greeting";
import { Rehearsal } from "./rehearsal";
import type { AddedStreamer, OnboardingStep } from "./steps";

/** A screen going out (`--animate-screen-out`), and the window at the end. */
const SCREEN_OUT_MS = 260;
const WINDOW_OUT_MS = 600;
/** How long "That's it." stays. */
const DONE_MS = 1900;
/**
 * When the page behind it opens: once the words stand still. Drawing a page for the first time on
 * a PC can stop everything on screen for a moment.
 */
const PAGE_MS = 1000;
/** How long the tools step waits for the checks before it shows without them. */
const CHECKS_MS = 3000;

/** No fades to wait for: reduced motion, or a browser that can't say. */
function still(): boolean {
  return (
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? true
  );
}

/**
 * Every step on the way, in order. The short way, for someone who skipped the greeting, asks for
 * the essentials only. Otherwise the Twitch keys come up only for a streamer who needs them.
 */
export function onboardingSteps(
  short: boolean,
  extra: readonly OnboardingStep[] = EXTRA_ONBOARDING_STEPS,
): readonly OnboardingStep[] {
  return [TOOLS_STEP, short ? TWITCH_STEP : STREAMER_STEP, ...extra, DONE_STEP];
}

/** The welcome screen itself. */
export function Onboarding({
  onClose,
  seen = null,
  fadeIn = false,
  extra,
}: {
  onClose: () => void;
  /** What was already played before the app opened: null starts with the greeting. */
  seen?: WelcomeSeen;
  /** Opened over a page someone was looking at, instead of over nothing. */
  fadeIn?: boolean;
  extra?: readonly OnboardingStep[];
}) {
  const titleId = useId();
  const router = useRouter();
  const preflight = usePreflightSetup();
  const [short, setShort] = useState(seen === "skipped");
  const [current, setCurrent] = useState<string>(
    seen === null ? "greeting" : TOOLS_STEP.id,
  );
  const [leaving, setLeaving] = useState(false);
  const [closing, setClosing] = useState(false);
  const [streamer, setStreamer] = useState<AddedStreamer | null>(null);
  const [waitingChannel, setWaitingChannel] = useState("");
  const [checksLate, setChecksLate] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // Home's link box gets the focus once the window has really gone: while it's still there, its
  // dialog takes the focus back.
  const focusLink = useRef(false);
  useEffect(
    () => () => {
      if (focusLink.current) window.setTimeout(requestLinkFocus, 0);
    },
    [],
  );
  useLayoutEffect(showPage, []);

  const steps = onboardingSteps(short, extra);
  const step =
    steps.find((each) => each.id === current) ??
    (current === TWITCH_STEP.id ? TWITCH_STEP : null);

  const { report, loadFailed, missingTools, running } = preflight;
  const toolsMissing =
    missingTools.length > 0 ||
    (report?.checks.some(
      (check) => check.status === "fail" && check.source === "config",
    ) ??
      false);
  const twitchWorks =
    report?.checks.some(
      (check) => check.name === "twitch_credentials" && check.status === "ok",
    ) ?? false;

  /** Fade the screen out, then show another one. */
  const go = useCallback((id: string) => {
    window.clearTimeout(timer.current);
    if (still()) {
      setCurrent(id);
      return;
    }
    setLeaving(true);
    timer.current = window.setTimeout(() => {
      setLeaving(false);
      setCurrent(id);
    }, SCREEN_OUT_MS);
  }, []);

  /** The step after `id`: the Twitch keys only when they're missing. */
  const following = (id: string): string => {
    const after = steps[steps.findIndex((each) => each.id === id) + 1];
    if (!after) return DONE_STEP.id;
    return after.id === TWITCH_STEP.id && twitchWorks
      ? following(after.id)
      : after.id;
  };
  /** The keys a streamer needs are a detour from that streamer's step. */
  const detour = current === TWITCH_STEP.id && !short;
  const next = () => go(following(detour ? STREAMER_STEP.id : current));

  // Tools that are there, or on their way after a reload, need no screen: nothing was shown
  // yet, so there's nothing to fade.
  if (
    current === TOOLS_STEP.id &&
    !leaving &&
    report !== null &&
    (!toolsMissing || running)
  ) {
    setCurrent(following(TOOLS_STEP.id));
  }
  const waitingForChecks =
    current === TOOLS_STEP.id && report === null && !loadFailed;
  useEffect(() => {
    if (!waitingForChecks) return;
    const late = window.setTimeout(() => setChecksLate(true), CHECKS_MS);
    return () => window.clearTimeout(late);
  }, [waitingForChecks]);

  let back: (() => void) | null = null;
  if (detour) back = () => go(STREAMER_STEP.id);
  else if (step !== null && current !== TOOLS_STEP.id) {
    const before = steps[steps.indexOf(step) - 1];
    if (before && (before.id !== TOOLS_STEP.id || (toolsMissing && !running)))
      back = () => go(before.id);
  }

  /** Fade the whole window out. From here on it doesn't open by itself again. */
  const close = () => {
    markOnboardingDone();
    if (closing) return;
    window.clearTimeout(timer.current);
    if (still()) {
      onClose();
      return;
    }
    setClosing(true);
    timer.current = window.setTimeout(onClose, WINDOW_OUT_MS);
  };

  // "That's it.": the app gets ready behind it, then it fades to where to go on.
  const finish = useRef<() => void>(() => {});
  useEffect(() => {
    finish.current = () => {
      focusLink.current = streamer === null;
      close();
    };
  });
  const login = streamer?.login ?? null;
  useEffect(() => {
    if (current !== DONE_STEP.id) return;
    markOnboardingDone();
    let opened = false;
    const openPage = () => {
      if (!opened) router.push(login ? channelHref(login) : "/");
      opened = true;
    };
    if (still()) openPage();
    const open = window.setTimeout(openPage, PAGE_MS);
    const stay = window.setTimeout(() => finish.current(), DONE_MS);
    return () => {
      window.clearTimeout(open);
      window.clearTimeout(stay);
      openPage(); // Closed before its time.
    };
  }, [current, login, router]);

  const greeting = current === "greeting";
  return (
    <Dialog
      labelledBy={titleId}
      onClose={() => close()}
      variant="screen"
      className={
        closing
          ? "pointer-events-none opacity-0 transition-opacity duration-[600ms] ease-in-out"
          : `transition-opacity ${fadeIn ? "motion-safe:animate-window-in" : ""}`
      }
    >
      <div
        aria-hidden="true"
        className="welcome-glow pointer-events-none motion-safe:animate-glow-in"
      />
      <div
        className="below-window-buttons relative min-h-0 flex-1 overflow-y-auto"
        data-testid="onboarding"
        data-step={current}
      >
        {current !== DONE_STEP.id && (
          <Button
            variant="ghost"
            size="sm"
            className="absolute top-[calc(var(--window-top)+1.25rem)] right-5"
            onClick={() => {
              if (greeting) {
                setShort(true);
                go(TOOLS_STEP.id);
              } else close();
            }}
          >
            {greeting ? "Skip intro" : "Skip setup"}
          </Button>
        )}
        <div className="grid min-h-full grid-cols-[minmax(0,1fr)] place-items-center px-5 pt-[clamp(2.5rem,9.4vh,5rem)] pb-[clamp(5rem,13.1vh,7rem)] sm:px-8 short:pt-10 short:pb-20">
          <div
            // Keyed, so each step starts fresh and comes in by itself.
            key={current}
            className={`w-full ${leaving ? "pointer-events-none motion-safe:animate-screen-out" : ""}`}
          >
            {greeting ? (
              <Greeting titleId={titleId} onDone={() => go(TOOLS_STEP.id)} />
            ) : (
              step &&
              !(waitingForChecks && !checksLate) && (
                <step.Component
                  next={next}
                  back={back}
                  keysSaved={detour ? () => go(STREAMER_STEP.id) : next}
                  preflight={preflight}
                  titleId={titleId}
                  streamer={streamer}
                  setStreamer={(added) => {
                    setWaitingChannel("");
                    setStreamer(added);
                  }}
                  waitingChannel={waitingChannel}
                  askForKeys={(channel) => {
                    setWaitingChannel(channel);
                    go(TWITCH_STEP.id);
                  }}
                />
              )
            )}
          </div>
        </div>
      </div>
      {current === TOOLS_STEP.id && <Rehearsal />}
      <DownloadLine preflight={preflight} />
    </Dialog>
  );
}

/**
 * Opens the welcome screen by itself on a fresh install, and again when Settings asks. Lives in
 * the app shell; renders nothing in the browser mock or the sample.
 */
export function OnboardingLayer() {
  // Each opening gets a new key, so it starts from the beginning.
  const [session, setSession] = useState<{
    key: number;
    seen: WelcomeSeen;
    replay: boolean;
  } | null>(null);
  const nextKey = useRef(0);

  useEffect(() => {
    if (!onboardingPossible()) return;
    let cancelled = false;
    const api = getApiClient();
    const open = (seen: WelcomeSeen, replay: boolean) => {
      nextKey.current += 1;
      setSession({ key: nextKey.current, seen, replay });
    };
    Promise.all([api.getHealth(), api.listJobs({ limit: 1 })])
      .then(([health, library]) => {
        if (cancelled) return;
        if (shouldAutoShowOnboarding({ health, libraryTotal: library.total })) {
          if (nextKey.current === 0) open(welcomeSeen(), false);
          return;
        }
        showPage();
        // Someone with a library knows the app: don't hold Home back for this again.
        if (library.total > 0) markOnboardingDone();
      })
      // The server is down or old: the pages say so; the welcome screen just doesn't open.
      .catch(showPage);
    const replay = () => open(null, true);
    window.addEventListener(ONBOARDING_OPEN_EVENT, replay);
    return () => {
      cancelled = true;
      window.removeEventListener(ONBOARDING_OPEN_EVENT, replay);
    };
  }, []);

  if (session === null) return null;
  return (
    <Onboarding
      key={session.key}
      seen={session.seen}
      fadeIn={session.replay}
      onClose={() => {
        setSession(null);
        // Tools or keys may have changed: the top bar's setup status checks again.
        window.dispatchEvent(new Event(PREFLIGHT_CHANGED_EVENT));
      }}
    />
  );
}
