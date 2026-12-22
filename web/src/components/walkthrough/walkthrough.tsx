"use client";

// A guided walkthrough's coach marks (#347): for the current step, a ring around its target and
// a small card beside it with the text, "Step 2 of 8", Back and Next. Steps are data
// (`WalkthroughStep`, model.ts); the host keeps the state (`useWalkthrough`) and says where the
// app is (`location`), so the same component runs the sample tour and in-app onboarding (#355).
//
// It never blocks the page: the spotlight (the page dimmed around the step's target) and the ring
// let clicks through, and the card is the only thing it puts in the way. An action step keeps
// Next off until the visitor does the thing (the target pulses meanwhile); its ✕ always works.
// Once they do it, the card stays for a calm moment with a thin accent fill across its bottom
// (`REST_MS`, or a step's `restAfter`) and a tick in place of its text, so they see it worked;
// the next step's text fades in after that. The last step glides to the middle, with confetti when
// the host asks for it (`celebrate`); reduced motion skips the fill animation, the glide and the
// confetti. Esc on the card (or its ✕) skips the tour and restores focus, ←/→ step it. When a modal
// `<Dialog>` is open, the card portals into that dialog's overlay host so it stays inside
// `aria-modal="true"` and shares the dialog's Tab trap. On a phone the card docks along the top or
// bottom edge, away from what it points at and below an open dialog's Close button.

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import {
  activeDialogOverlayHost,
  activeDialogPanel,
  focusableWithin,
  subscribeActiveDialog,
} from "@/components/ui/dialog";
import { placeFloating, useMounted } from "@/components/ui/floating";
import { IconButton } from "@/components/ui/icon-button";
import { CheckCircleIcon, CloseIcon } from "@/components/ui/icons";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import { Confetti } from "./confetti";
import {
  DEFAULT_WAIT_MS,
  REST_MS,
  doneTriggersOf,
  IDLE,
  parseWalkthroughState,
  targetSelectors,
  triggersOf,
  walkthroughReducer,
  type WalkthroughAction,
  type WalkthroughLocation,
  type WalkthroughState,
  type WalkthroughStep,
} from "./model";

/** The first match of `selector` that is on screen (a page kept hidden by Next doesn't count). */
export function visibleElement(selector: string): HTMLElement | null {
  let matches: NodeListOf<HTMLElement>;
  try {
    matches = document.querySelectorAll<HTMLElement>(selector);
  } catch {
    return null; // a bad selector is a missing target
  }
  for (const element of matches) {
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) return element;
  }
  return null;
}

/** The first of `selectors` with a match on screen, tried in order, and which one it was. */
function firstVisible(selectors: readonly string[]): {
  element: HTMLElement | null;
  which: number;
} {
  for (const [which, selector] of selectors.entries()) {
    const element = visibleElement(selector);
    if (element) return { element, which };
  }
  return { element: null, which: -1 };
}

/** One box around every visible match of `selector`, or null when none shows. */
function unionBox(selector: string): Box | null {
  let elements: NodeListOf<HTMLElement>;
  try {
    elements = document.querySelectorAll<HTMLElement>(selector);
  } catch {
    return null;
  }
  let top = Infinity;
  let left = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) continue;
    top = Math.min(top, rect.top);
    left = Math.min(left, rect.left);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  if (top === Infinity) return null;
  return { top, left, width: right - left, height: bottom - top };
}

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface TargetState {
  /** Which step this was measured for. */
  step: number;
  element: HTMLElement | null;
  /** Which of the step's target selectors matched (-1: none). */
  which: number;
  box: Box | null;
  /** What stays lit (the target's box unless the step names a `spotlight`). */
  spot: Box | null;
  /** The step has a target, it isn't on the page and `waitMs` has passed. */
  missing: boolean;
  /** An action step's `isDone()` holds. */
  done: boolean;
  /** Where the open dialog's Close button ends, in px from the top (0 with none on screen). */
  closeBottom: number;
}

function dialogCloseBottom(): number {
  const close = activeDialogPanel()?.querySelector("[data-dialog-close]");
  return Math.max(0, Math.round(close?.getBoundingClientRect().bottom ?? 0));
}

function sameBox(a: Box | null, b: Box | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    Math.round(a.top) === Math.round(b.top) &&
    Math.round(a.left) === Math.round(b.left) &&
    Math.round(a.width) === Math.round(b.width) &&
    Math.round(a.height) === Math.round(b.height)
  );
}

const nextFrame = (callback: () => void): (() => void) => {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(callback, 50);
  return () => clearTimeout(id);
};

/** Subscribe to viewport width & height so cards reposition on resize (even without a target). */
function useViewport(): { width: number; height: number } {
  const [size, setSize] = useState(() =>
    typeof window === "undefined"
      ? { width: 1280, height: 800 }
      : { width: window.innerWidth, height: window.innerHeight },
  );
  useEffect(() => {
    const update = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      setSize((current) =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      );
    };
    update();
    window.addEventListener("resize", update);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      vv?.removeEventListener("resize", update);
    };
  }, []);
  return size;
}

/**
 * Follows the step's target every frame (it moves with scrolling, layout and animations), and
 * reports `appears` triggers. Measures nothing while `active` is false.
 */
function useStepTarget(
  step: WalkthroughStep | null,
  index: number,
  active: boolean,
  waitClearRef: { current: number | null },
  onAppear: () => void,
): TargetState {
  const [state, setState] = useState<TargetState>({
    step: -1,
    element: null,
    which: -1,
    box: null,
    spot: null,
    missing: false,
    done: false,
    closeBottom: 0,
  });
  const appearRef = useRef(onAppear);
  useEffect(() => {
    appearRef.current = onAppear;
  }, [onAppear]);

  useEffect(() => {
    if (!active || step === null) return;
    const started = Date.now();
    const waitMs = step.waitMs ?? DEFAULT_WAIT_MS;
    const appears = triggersOf(step).flatMap((trigger) =>
      trigger.kind === "appears" ? [trigger.selector] : [],
    );
    let armed = waitClearRef.current !== index;
    let last: TargetState | null = null;
    let cancel = () => {};
    const selectors = targetSelectors(step);
    const tick = () => {
      const { element, which } = firstVisible(selectors);
      const rect = element?.getBoundingClientRect() ?? null;
      const box: Box | null = rect
        ? {
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }
        : null;
      const spot = step.spotlight ? (unionBox(step.spotlight) ?? box) : box;
      const missing =
        selectors.length > 0 && !element && Date.now() - started >= waitMs;
      let done = false;
      try {
        done = step.action?.isDone?.() ?? false;
      } catch {
        done = false;
      }
      const closeBottom = dialogCloseBottom();
      if (
        last === null ||
        last.element !== element ||
        last.missing !== missing ||
        last.done !== done ||
        last.closeBottom !== closeBottom ||
        !sameBox(last.box, box) ||
        !sameBox(last.spot, spot)
      ) {
        last = {
          step: index,
          element,
          which,
          box,
          spot,
          missing,
          done,
          closeBottom,
        };
        setState(last);
      }
      if (appears.length > 0) {
        const visible = appears.some(
          (selector) => visibleElement(selector) !== null,
        );
        if (!armed) {
          if (!visible) {
            armed = true;
            if (waitClearRef.current === index) waitClearRef.current = null;
          }
        } else if (visible) {
          appearRef.current();
        }
      }
      cancel = nextFrame(tick);
    };
    tick();
    return () => cancel();
  }, [active, step, index, waitClearRef]);

  return state.step === index
    ? state
    : {
        step: index,
        element: null,
        which: -1,
        box: null,
        spot: null,
        missing: false,
        done: false,
        closeBottom: 0,
      };
}

export interface UseWalkthroughOptions {
  /** Keep the state in `sessionStorage` under this key, so a reload carries on. */
  storageKey?: string;
}

/**
 * The walkthrough's state and its `dispatch` (see `walkthroughReducer`), over `steps`. With a
 * `storageKey` the state survives a reload of the tab.
 */
export function useWalkthrough(
  steps: readonly WalkthroughStep[],
  { storageKey }: UseWalkthroughOptions = {},
): [WalkthroughState, (action: WalkthroughAction) => void] {
  const count = steps.length;
  const [state, setState] = useState<WalkthroughState>(() => {
    if (!storageKey || typeof window === "undefined") return IDLE;
    try {
      return (
        parseWalkthroughState(
          window.sessionStorage.getItem(storageKey),
          count,
        ) ?? IDLE
      );
    } catch {
      return IDLE;
    }
  });
  useEffect(() => {
    if (!storageKey) return;
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      // No storage: the walkthrough just doesn't survive a reload.
    }
  }, [state, storageKey]);
  const dispatch = useCallback(
    (action: WalkthroughAction) =>
      setState((current) => walkthroughReducer(current, action, count)),
    [count],
  );
  return [state, dispatch];
}

export interface WalkthroughProps {
  steps: readonly WalkthroughStep[];
  state: WalkthroughState;
  dispatch: (action: WalkthroughAction) => void;
  /** Where the app is, for `page` triggers. */
  location: WalkthroughLocation;
  /** The card's accessible name before the step's title ("Sample tour"). */
  label: string;
  /** The last step's Next. Default "Done". */
  finishLabel?: string;
  /** The last step's Next as a secondary button, when `finishExtra` is the main action. */
  finishSecondary?: boolean;
  /** Shown after the last step's buttons (a download link, say). */
  finishExtra?: ReactNode;
  /** Whether the last step has Back. Default true. */
  finishBack?: boolean;
  /** Hide the card and the ring for now (another dialog is up), keeping window triggers listening. */
  paused?: boolean;
  /** Suspend the walkthrough completely (visitor left its supported routes): disables triggers too. */
  suspended?: boolean;
  /** Called right before advancing on Next, so the host can run cross-view navigation. */
  onNext?: (step: WalkthroughStep) => void;
  /** Called right before stepping Back, so the host can reconcile routes or open UI. */
  onBack?: (fromStep: WalkthroughStep, toStep: WalkthroughStep) => void;
  /** Confetti when the last step shows (not with reduced motion). */
  celebrate?: boolean;
}

/**
 * The calm moment after the visitor did something (see the module comment): the card stays on
 * step `from` with a thin fill at its bottom until it ends, then moves to `to` (the same step
 * when only its target changed). `lit` is what stays lit meanwhile (`keepSpotlight`).
 */
interface Rest {
  from: number;
  to: number;
  started: number;
  ms: number;
  endsEarly?: () => boolean;
  lit: Lit | null;
}

/** What stays lit, followed every frame: a step's `spotlight` (all its matches) or its target. */
interface Lit {
  selector: string;
  union: boolean;
}

function litBox(lit: Lit): Box | null {
  if (lit.union) return unionBox(lit.selector);
  const rect = visibleElement(lit.selector)?.getBoundingClientRect();
  return rect
    ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
    : null;
}

/** `lit`'s box as it moves (the dialog scrolls to the next target meanwhile, say). */
function useLitBox(lit: Lit | null): Box | null {
  const [state, setState] = useState<{ lit: Lit; box: Box | null } | null>(
    null,
  );
  useEffect(() => {
    if (lit === null) return;
    let last: Box | null | undefined;
    let cancel = () => {};
    const tick = () => {
      const box = litBox(lit);
      if (last === undefined || !sameBox(last, box)) {
        last = box;
        setState({ lit, box });
      }
      cancel = nextFrame(tick);
    };
    tick();
    return () => cancel();
  }, [lit]);
  return lit !== null && state?.lit === lit ? state.box : null;
}

/** A key cap in the card's key hints. */
const KEY_CLASS =
  "inline-flex h-4 min-w-4 items-center justify-center rounded-sm border border-border-strong px-1 font-sans text-2xs leading-none";

/** A focused control the tour's ← → may act on: a plain button or link, not one with arrow keys of its own. */
const ARROW_FREE_CONTROL =
  'a[href]:not([role]), button:not([role]), [role="button"], [role="link"]';

/** Room around the target that the ring leaves, in px. */
const RING_GAP = 6;
/** The dim around the lit target: fades in, and follows the target as it moves. */
const SPOTLIGHT_CLASS =
  "pointer-events-none fixed z-[68] rounded-card shadow-[0_0_0_200vmax_var(--scrim)] transition-[top,left,width,height] duration-200 ease-out motion-safe:animate-tour-dim-in motion-reduce:transition-none";
/** Below this width the card sits along an edge instead of beside the target. */
const DOCK_BELOW_PX = 640;
const EDGE_PX = 12;

/** The coach marks for `state`'s step (see the module comment). Renders nothing when idle. */
export function Walkthrough({
  steps,
  state,
  dispatch,
  location,
  label,
  finishLabel = "Done",
  finishSecondary = false,
  finishExtra,
  finishBack = true,
  paused = false,
  suspended = false,
  onNext,
  onBack,
  celebrate = false,
}: WalkthroughProps) {
  const mounted = useMounted();
  const reducedMotion = usePrefersReducedMotion();
  const viewport = useViewport();
  const dialogOverlayHost = useSyncExternalStore(
    subscribeActiveDialog,
    activeDialogOverlayHost,
    () => null,
  );
  const running = state.status === "running" && steps.length > 0 && !suspended;
  const active = running && !paused;
  const index = state.index;
  const step = running ? (steps[index] ?? null) : null;
  const last = index === steps.length - 1;
  const titleId = useId();
  const bodyId = useId();
  const hintId = useId();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [cardSize, setCardSize] = useState({ width: 352, height: 176 });
  // When Back moves to an earlier step whose `page`/`appears` trigger is still momentarily true
  // (e.g., while closing a clip pop-up or panel), wait for it to clear before arming again.
  const waitClearForRef = useRef<number | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const advance = useCallback(
    () => dispatch({ type: "advanceFrom", index }),
    [dispatch, index],
  );

  // The calm pause after an action (see `Rest`). The ref guards against a trigger that fires
  // again (a page trigger re-checked) during the pause for the step it started on.
  const [rest, setRest] = useState<Rest | null>(null);
  const restRef = useRef<Rest | null>(null);
  // The step whose text faded in after a pause (so only that card's text fades).
  const [revealed, setRevealed] = useState<number | null>(null);
  // Which of this step's targets shows, for `keepSpotlight` (the target state comes after the
  // triggers).
  const whichRef = useRef(-1);
  const startRest = useCallback((next: Rest) => {
    restRef.current = next;
    setRest(next);
  }, []);
  // A trigger moved the step on: the card stays for a calm moment, then the next step shows.
  const advanceAfterAction = useCallback(() => {
    // A real advance already under way ignores repeat triggers. A same-step pause (a target-list
    // change) must not swallow the visitor's next action: it becomes the advance pause instead.
    const current = restRef.current;
    if (
      current !== null &&
      (current.from !== index || current.to !== current.from)
    ) {
      return;
    }
    const after = step?.restAfter;
    let lit: Lit | null = null;
    if (step && after?.keepSpotlight) {
      const selector = targetSelectors(step)[whichRef.current];
      if (step.spotlight) lit = { selector: step.spotlight, union: true };
      else if (selector) lit = { selector, union: false };
    }
    startRest({
      from: index,
      to: index + 1,
      started: Date.now(),
      ms: Math.max(REST_MS, after?.ms ?? REST_MS),
      endsEarly: after?.endsEarly,
      lit,
    });
  }, [index, step, startRest]);
  useEffect(() => {
    if (rest === null) return;
    const end = () => {
      const finished = restRef.current;
      restRef.current = null;
      setRest(null);
      if (finished && finished.to !== finished.from) {
        setRevealed(finished.to);
        dispatch({ type: "advanceFrom", index: finished.from });
      }
    };
    const timer = window.setInterval(() => {
      // A walkthrough that stopped (skipped, finished, suspended) forgets its rest.
      if (!running) {
        restRef.current = null;
        setRest(null);
        return;
      }
      const elapsed = Date.now() - rest.started;
      let early = false;
      if (elapsed >= REST_MS && rest.endsEarly) {
        try {
          early = rest.endsEarly();
        } catch {
          early = true;
        }
      }
      if (elapsed >= rest.ms || early) end();
    }, 100);
    return () => window.clearInterval(timer);
  }, [rest, running, dispatch]);
  // A rest for another step (the step changed meanwhile, browser Back say) shows nothing, and
  // no longer guards: doing the thing again moves on again.
  const liveRest = running && rest?.from === index ? rest : null;
  const resting = liveRest !== null;
  useEffect(() => {
    if (rest !== null && rest.from !== index) restRef.current = null;
  }, [rest, index]);

  const target = useStepTarget(
    step,
    index,
    active,
    waitClearForRef,
    advanceAfterAction,
  );
  useEffect(() => {
    whichRef.current = target.which;
  }, [target.which]);
  // Where the card sat at its latest target, so it can stay put during a pause if its target
  // goes away on a page change.
  const [lastBox, setLastBox] = useState<Box | null>(null);
  if (target.box !== null && !sameBox(target.box, lastBox)) {
    setLastBox(target.box);
  }
  const litBoxNow = useLitBox(liveRest?.lit ?? null);

  // The step's target changed to an earlier choice of its list (the Captions button opened the
  // colours): keep the card up with its pause fill while it moves to the new target.
  const targetWhich = target.which;
  const whichFor = useRef<{ index: number; which: number } | null>(null);
  useEffect(() => {
    if (!active) return;
    const prev = whichFor.current;
    whichFor.current = { index, which: targetWhich };
    if (
      prev !== null &&
      prev.index === index &&
      prev.which > targetWhich &&
      targetWhich >= 0 &&
      restRef.current === null
    ) {
      startRest({
        from: index,
        to: index,
        started: Date.now(),
        ms: REST_MS,
        lit: null,
      });
    }
  }, [active, index, targetWhich, startRest]);

  // An action step's `doneOn` fired (kept per step, so Back to a step already done keeps Next on).
  const [doneSteps, setDoneSteps] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Ending the walkthrough (skipped, finished or suspended) forgets them.
  const [doneWhileRunning, setDoneWhileRunning] = useState(running);
  if (doneWhileRunning !== running) {
    setDoneWhileRunning(running);
    if (!running && doneSteps.size > 0) setDoneSteps(new Set());
  }
  // An action step whose advance trigger fired is done even without `doneOn`/`isDone`: the pause
  // on the way to the next step (to !== from) shows Next unlocked and drops the old hint, so Next
  // or → can end the pause at once.
  const advancingPause = liveRest !== null && liveRest.to !== liveRest.from;
  const done =
    step?.action !== undefined &&
    (target.done || doneSteps.has(step.id) || advancingPause);
  const gated = step?.action !== undefined && !done;
  // The card says "done" while it pauses, instead of asking again for what was just done. It
  // keeps its size, so nothing jumps.
  const [askingHeight, setAskingHeight] = useState(0);

  // `dom` and `window` triggers: `window` triggers stay live while `paused` (e.g. a modal note
  // closing advances the step behind it), while `suspended` disables everything off-route.
  useEffect(() => {
    if (!running || step === null) return;
    const cleanups: (() => void)[] = [];
    for (const trigger of triggersOf(step)) {
      if (trigger.kind === "dom") {
        if (paused) continue;
        const selectors = trigger.selector
          ? [trigger.selector]
          : targetSelectors(step);
        if (selectors.length === 0) continue;
        const listener = (event: Event) => {
          const element = event.target instanceof Element ? event.target : null;
          if (!element || element.closest("[data-walkthrough-card]")) return;
          if (selectors.some((selector) => element.closest(selector))) {
            advanceAfterAction();
          }
        };
        document.addEventListener(trigger.event, listener, true);
        cleanups.push(() =>
          document.removeEventListener(trigger.event, listener, true),
        );
      } else if (trigger.kind === "window") {
        const listener = () => advanceAfterAction();
        window.addEventListener(trigger.event, listener);
        cleanups.push(() =>
          window.removeEventListener(trigger.event, listener),
        );
      }
    }
    const markDone = () => {
      const id = step.id;
      setDoneSteps((current) =>
        current.has(id) ? current : new Set([...current, id]),
      );
    };
    for (const trigger of doneTriggersOf(step)) {
      if (trigger.kind === "dom") {
        if (paused) continue;
        const selectors = trigger.selector
          ? [trigger.selector]
          : targetSelectors(step);
        if (selectors.length === 0) continue;
        const listener = (event: Event) => {
          const element = event.target instanceof Element ? event.target : null;
          if (!element || element.closest("[data-walkthrough-card]")) return;
          if (selectors.some((selector) => element.closest(selector))) {
            markDone();
          }
        };
        document.addEventListener(trigger.event, listener, true);
        cleanups.push(() =>
          document.removeEventListener(trigger.event, listener, true),
        );
      } else {
        window.addEventListener(trigger.event, markDone);
        cleanups.push(() =>
          window.removeEventListener(trigger.event, markDone),
        );
      }
    }
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [running, paused, step, advanceAfterAction]);

  // `page` triggers: the visitor got where the step leads (never loops right after Back).
  useEffect(() => {
    if (!active || step === null) return;
    const pageTriggers = triggersOf(step).filter(
      (trigger) => trigger.kind === "page",
    );
    if (pageTriggers.length === 0) return;
    const reached = pageTriggers.some((trigger) => trigger.matches(location));
    if (waitClearForRef.current === index) {
      if (!reached) waitClearForRef.current = null;
      return;
    }
    if (reached) advanceAfterAction();
  }, [active, step, location, index, advanceAfterAction]);

  // A step whose target never came: skip it when it says so (not during a pause).
  useEffect(() => {
    if (active && target.missing && step?.ifMissing === "skip" && !resting) {
      advance();
    }
  }, [active, target.missing, step, advance, resting]);

  // Bring the target into view once per step, again when the window changes size (a phone
  // turned, a desktop window narrowed to a phone's width) and again when the target is a new
  // element (the page swapped views under the same step).
  const scrolledFor = useRef<string | null>(null);
  const scrolledTo = useRef<Element | null>(null);
  const stepKey = `${state.status}:${index}`;
  const scrollKey = `${stepKey}:${viewport.width}x${viewport.height}`;
  useEffect(() => {
    const element = target.element;
    if (
      !active ||
      !element ||
      (scrolledFor.current === scrollKey && scrolledTo.current === element)
    ) {
      return;
    }
    scrolledFor.current = scrollKey;
    scrolledTo.current = element;
    const bringIntoView = (behavior: ScrollBehavior) => {
      const rect = element.getBoundingClientRect();
      const height = window.innerHeight;
      const shows =
        rect.top >= 0 &&
        rect.top <= height - Math.min(rect.height, height * 0.4);
      if (!shows && typeof element.scrollIntoView === "function") {
        element.scrollIntoView({
          block: rect.height > height ? "start" : "center",
          inline: "nearest",
          behavior,
        });
      }
    };
    bringIntoView(reducedMotion ? "auto" : "smooth");
    // A page still settling (a view that just swapped in, media sizing itself) can cut a smooth
    // scroll short; check once more when it's done.
    const retry = window.setTimeout(() => bringIntoView("auto"), 900);
    return () => window.clearTimeout(retry);
  }, [active, target.element, scrollKey, reducedMotion]);

  // During a pause the card stays up even if its target goes away (a page changed under it).
  const shown =
    active &&
    step !== null &&
    (resting || !step.target || target.box !== null || target.missing) &&
    !(target.missing && step.ifMissing === "skip" && !resting);
  // Confetti once each time the last step shows.
  const celebrating =
    celebrate &&
    shown &&
    !resting &&
    last &&
    state.status === "running" &&
    !reducedMotion;
  const phone = viewport.width < DOCK_BELOW_PX;

  // Measure the card for placing it (re-measure whenever the portal host changes, and ignore
  // zero sizes emitted when an old portal host tears down).
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!shown || !card) return;
    const measure = () => {
      if (!card.isConnected) return;
      const width = card.offsetWidth;
      const height = card.offsetHeight;
      if (width <= 0 || height <= 0) return;
      if (!advancingPause) setAskingHeight(height);
      setCardSize((size) =>
        size.width === width && size.height === height
          ? size
          : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    return () => observer.disconnect();
  }, [shown, index, viewport.width, dialogOverlayHost, advancingPause]);

  // ← and → also step the tour while focus is on a plain button or link the step points at (the
  // Download and Share an export just revealed, say). They press the card's own Back and Next,
  // so a waiting step stays put. Controls that use arrows themselves (colour radios, sliders,
  // tabs, fields) and everything outside the target keep their keys.
  const targetElement = target.element;
  useEffect(() => {
    if (!shown || !targetElement) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (event.key !== "ArrowRight" && event.key !== "ArrowLeft")
      ) {
        return;
      }
      const focused = document.activeElement;
      if (
        !(focused instanceof HTMLElement) ||
        !targetElement.contains(focused) ||
        cardRef.current?.contains(focused) ||
        !focused.matches(ARROW_FREE_CONTROL)
      ) {
        return;
      }
      const button = cardRef.current?.querySelector<HTMLButtonElement>(
        event.key === "ArrowRight"
          ? "[data-walkthrough-next]"
          : "[data-walkthrough-back]",
      );
      if (!button) return;
      event.preventDefault();
      if (!button.disabled) button.click();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [shown, targetElement]);

  // Each new step (and every portal-host transition, e.g. returning to the page after a modal
  // dialog closes) takes focus to the mounted card so focus never falls to <body>. A pause
  // leaves the card and its focus where they are until the next step shows.
  const focusedFor = useRef<string | null>(null);
  const focusKey = `${stepKey}:${dialogOverlayHost ? "dialog" : "body"}`;
  useEffect(() => {
    if (!shown || resting || focusedFor.current === focusKey) return;
    if (focusedFor.current === null) {
      const current = document.activeElement;
      if (
        current instanceof HTMLElement &&
        current !== document.body &&
        current !== document.documentElement &&
        !cardRef.current?.contains(current)
      ) {
        previousFocusRef.current = current;
      }
    }
    focusedFor.current = focusKey;
    cardRef.current?.focus({ preventScroll: true });
  }, [shown, resting, focusKey, dialogOverlayHost]);
  useEffect(() => {
    if (!running) {
      focusedFor.current = null;
      previousFocusRef.current = null;
    }
  }, [running]);

  const restoreFocus = useCallback(() => {
    const panel = activeDialogPanel();
    if (panel?.isConnected) {
      (focusableWithin(panel)[0] ?? panel).focus({ preventScroll: true });
      return;
    }
    const prev = previousFocusRef.current;
    if (
      prev &&
      prev.isConnected &&
      prev !== document.body &&
      prev !== document.documentElement &&
      !cardRef.current?.contains(prev)
    ) {
      prev.focus({ preventScroll: true });
      return;
    }
    const el = target.element;
    if (el?.isConnected) {
      const control = focusableWithin(el)[0];
      if (control) {
        control.focus({ preventScroll: true });
        return;
      }
    }
    const fallback = document.querySelector<HTMLElement>("main");
    if (fallback) {
      if (!fallback.hasAttribute("tabindex") && fallback.tagName === "MAIN") {
        fallback.tabIndex = -1;
      }
      fallback.focus({ preventScroll: true });
    }
  }, [target.element]);

  if (!mounted || !shown || step === null) return null;

  // While the card is pausing after a target went away (a page change), it stays where it last
  // sat instead of jumping to the middle.
  const box = target.box ?? (resting ? lastBox : null);
  let cardStyle: CSSProperties;
  if (phone) {
    // A phone: along the edge the visible part of the target isn't near.
    let targetLow = false;
    if (box !== null) {
      const visTop = Math.max(0, box.top);
      const visBottom = Math.min(viewport.height, box.top + box.height);
      targetLow = (visTop + visBottom) / 2 > viewport.height / 2;
    }
    cardStyle = {
      left: EDGE_PX,
      right: EDGE_PX,
      // At the top it starts below an open dialog's Close button, which stays in reach.
      ...(targetLow
        ? { top: target.closeBottom + EDGE_PX }
        : { bottom: EDGE_PX }),
    };
  } else if (box) {
    const placed = placeFloating(
      {
        top: box.top - RING_GAP,
        left: box.left - RING_GAP,
        width: box.width + RING_GAP * 2,
        height: box.height + RING_GAP * 2,
      },
      cardSize,
      viewport,
      step.placement ?? "bottom",
      "center",
      10,
    );
    cardStyle = { top: placed.top, left: placed.left };
  } else {
    cardStyle = {
      top: Math.max(EDGE_PX, (viewport.height - cardSize.height) / 2),
      left: Math.max(EDGE_PX, (viewport.width - cardSize.width) / 2),
    };
  }

  function skip() {
    restoreFocus();
    waitClearForRef.current = null;
    restRef.current = null;
    setRest(null);
    dispatch({ type: "skip" });
  }

  function back() {
    if (index <= 0) return;
    const prevStep = steps[index - 1];
    waitClearForRef.current = index - 1;
    restRef.current = null;
    setRest(null);
    if (step && prevStep) onBack?.(step, prevStep);
    dispatch({ type: "back" });
  }

  function next() {
    if (gated) return;
    waitClearForRef.current = null;
    restRef.current = null;
    setRest(null);
    if (step) onNext?.(step);
    if (step?.onNext) {
      step.onNext();
    } else if (step?.nextClicks) {
      const anchor = target.element;
      const clickable =
        step.nextClicks === true
          ? anchor
          : anchor
            ? anchor.querySelector<HTMLElement>(step.nextClicks)
            : visibleElement(step.nextClicks);
      clickable?.click();
    }
    if (last) restoreFocus();
    // Single index-guarded transition shared with synchronous triggers (no double-advance).
    dispatch({ type: "advanceFrom", index });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      // The tour's Escape only: not also the dialog or panel behind it.
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      skip();
    } else if (
      event.key === "ArrowRight" &&
      event.target === event.currentTarget
    ) {
      event.preventDefault();
      event.stopPropagation();
      next();
    } else if (
      event.key === "ArrowLeft" &&
      event.target === event.currentTarget &&
      index > 0
    ) {
      event.preventDefault();
      event.stopPropagation();
      back();
    }
  }

  const portalTarget = dialogOverlayHost ?? document.body;
  const title =
    done && step.action?.doneTitle ? step.action.doneTitle : step.title;
  const body = done && step.action?.doneBody ? step.action.doneBody : step.body;
  // A step with nothing to point at dims the whole page: the spotlight closes to a point in the
  // middle (from the last target, it closes smoothly).
  // While the card pauses, nothing is dimmed unless what the visitor watches stays lit.
  const spot: Box | null = resting
    ? litBoxNow
    : (target.spot ??
      (step.target
        ? null
        : {
            top: viewport.height / 2 + RING_GAP,
            left: viewport.width / 2 + RING_GAP,
            width: -RING_GAP * 2,
            height: -RING_GAP * 2,
          }));
  // The next step's text fades in once its pause ends (a card shown straight away rises in
  // whole).
  const textClass =
    revealed === index ? "motion-safe:animate-tour-text-in" : "";
  // The last step's card glides to its place (the middle) instead of jumping there.
  const glide = last
    ? " motion-safe:transition-[top,left] motion-safe:duration-500 motion-safe:ease-out"
    : "";

  return createPortal(
    <>
      {/* The spotlight: everything but the step's target dims, so the eye goes there. It takes
          no clicks. */}
      {spot && (
        <div
          aria-hidden="true"
          data-walkthrough-spotlight=""
          className={`${SPOTLIGHT_CLASS} ${last ? "motion-safe:duration-500" : ""}`}
          style={{
            top: spot.top - RING_GAP,
            left: spot.left - RING_GAP,
            width: spot.width + RING_GAP * 2,
            height: spot.height + RING_GAP * 2,
          }}
        />
      )}
      {celebrating && <Confetti />}
      {box && !resting && (
        <div
          aria-hidden="true"
          data-walkthrough-ring=""
          data-pulse={gated ? "" : undefined}
          // An action step's ring pulses until the visitor does the thing.
          className={`pointer-events-none fixed z-[69] rounded-card outline-2 outline-accent outline-solid ${
            gated
              ? "motion-safe:animate-tour-pulse"
              : "motion-safe:animate-pop-in"
          }`}
          style={{
            top: box.top - RING_GAP,
            left: box.left - RING_GAP,
            width: box.width + RING_GAP * 2,
            height: box.height + RING_GAP * 2,
          }}
        />
      )}
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="false"
        aria-label={label}
        aria-describedby={`${titleId} ${bodyId}`}
        tabIndex={-1}
        // Part of whatever dialog is open, and its keys are its own (the editor's shortcuts
        // stay out).
        data-floating-panel=""
        data-owns-keys=""
        data-walkthrough-card=""
        data-walkthrough-step={step.id}
        onKeyDown={handleKeyDown}
        className={`fixed z-[70] flex flex-col gap-2 rounded-card border border-border-strong bg-surface-elevated p-4 text-ink-primary outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-safe:animate-tour-card-in ${
          phone ? "" : "w-[22rem]"
        }${glide}`}
        style={
          advancingPause ? { ...cardStyle, minHeight: askingHeight } : cardStyle
        }
      >
        <div className={`flex items-center justify-between gap-2 ${textClass}`}>
          <p className="text-2xs font-medium text-ink-tertiary tabular-nums">
            Step {index + 1} of {steps.length}
          </p>
          <IconButton
            label={`Skip the ${label.toLowerCase()}`}
            size="sm"
            tooltip={false}
            className="-my-1 -mr-1.5"
            onClick={skip}
          >
            <CloseIcon />
          </IconButton>
        </div>
        <h2
          id={titleId}
          className={`flex items-center gap-1.5 text-label font-semibold text-balance ${textClass}`}
        >
          {advancingPause && (
            <CheckCircleIcon
              data-walkthrough-tick=""
              className="size-4 shrink-0 text-status-done motion-safe:animate-pop-in"
            />
          )}
          {title}
        </h2>
        <div
          id={bodyId}
          className={`text-sm leading-5 text-pretty text-ink-secondary ${textClass}`}
        >
          {advancingPause ? "Done." : body}
        </div>
        <div
          className={`mt-auto flex flex-wrap items-center justify-end gap-2 pt-2 ${textClass}`}
        >
          {gated ? (
            <p
              id={hintId}
              data-walkthrough-hint=""
              className="mr-auto text-2xs font-medium text-accent"
            >
              {step.action?.hint}
            </p>
          ) : (
            !phone &&
            !(last && finishExtra) && (
              // The keys that step the tour, for anyone who'd rather not reach for the mouse.
              // The end card with an extra action has no room for them.
              <span
                aria-hidden="true"
                className="mr-auto flex items-center gap-1 text-2xs text-ink-tertiary"
              >
                {index > 0 && <kbd className={KEY_CLASS}>←</kbd>}
                <kbd className={KEY_CLASS}>→</kbd>
              </span>
            )
          )}
          {index > 0 && !(last && !finishBack) && (
            <Button
              variant="secondary"
              size="sm"
              onClick={back}
              data-walkthrough-back=""
            >
              Back
            </Button>
          )}
          <Button
            size="sm"
            variant={last && finishSecondary ? "secondary" : "primary"}
            onClick={next}
            data-walkthrough-next=""
            disabled={gated}
            aria-describedby={gated ? hintId : undefined}
          >
            {last ? finishLabel : (step.nextLabel ?? "Next")}
          </Button>
          {last && finishExtra}
        </div>
        {/* The calm pause after an action: a thin fill across the card's bottom edge, linear over
            the rest's length. Under reduced motion it is a still full line. */}
        {liveRest !== null && (
          <div
            data-walkthrough-pause=""
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-4 bottom-1.5 h-0.5 overflow-hidden rounded-pill bg-surface-control"
          >
            <span
              data-walkthrough-pause-fill=""
              className="block h-full w-full origin-left rounded-pill bg-accent motion-safe:animate-tour-pause motion-reduce:animate-none"
              style={{ animationDuration: `${liveRest.ms}ms` }}
            />
          </div>
        )}
      </div>
    </>,
    portalTarget,
  );
}
