"use client";

// A guided walkthrough's coach marks (#347): for the current step, a ring around its target and
// a small card beside it with the text, "Step 2 of 8", Back and Next. Steps are data
// (`WalkthroughStep`, model.ts); the host keeps the state (`useWalkthrough`) and says where the
// app is (`location`), so the same component runs the sample tour and in-app onboarding (#355).
//
// It never blocks the page: no scrim, the ring lets clicks through, and the card is the only
// thing it puts in the way. Esc on the card (or its ✕) skips the tour and restores focus, ←/→
// step it. When a modal `<Dialog>` is open, the card portals into that dialog's overlay host so
// it stays inside `aria-modal="true"` and shares the dialog's Tab trap. On a phone the card
// docks along the top or bottom edge, away from what it points at.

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
import { CloseIcon } from "@/components/ui/icons";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import {
  DEFAULT_WAIT_MS,
  IDLE,
  parseWalkthroughState,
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
  box: Box | null;
  /** The step has a target, it isn't on the page and `waitMs` has passed. */
  missing: boolean;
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
    box: null,
    missing: false,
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
    const tick = () => {
      const element = step.target ? visibleElement(step.target) : null;
      const rect = element?.getBoundingClientRect() ?? null;
      const box: Box | null = rect
        ? {
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }
        : null;
      const missing =
        Boolean(step.target) && !element && Date.now() - started >= waitMs;
      if (
        last === null ||
        last.element !== element ||
        last.missing !== missing ||
        !sameBox(last.box, box)
      ) {
        last = { step: index, element, box, missing };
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
    : { step: index, element: null, box: null, missing: false };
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
  /** Shown beside the last step's buttons (a download link, say). */
  finishExtra?: ReactNode;
  /** Hide the card and the ring for now (another dialog is up), keeping window triggers listening. */
  paused?: boolean;
  /** Suspend the walkthrough completely (visitor left its supported routes): disables triggers too. */
  suspended?: boolean;
  /** Called right before advancing on Next, so the host can run cross-view navigation. */
  onNext?: (step: WalkthroughStep) => void;
  /** Called right before stepping Back, so the host can reconcile routes or open UI. */
  onBack?: (fromStep: WalkthroughStep, toStep: WalkthroughStep) => void;
}

/** Room around the target that the ring leaves, in px. */
const RING_GAP = 6;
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
  finishExtra,
  paused = false,
  suspended = false,
  onNext,
  onBack,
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
  const target = useStepTarget(step, index, active, waitClearForRef, advance);

  // `dom` and `window` triggers: `window` triggers stay live while `paused` (e.g. a modal note
  // closing advances the step behind it), while `suspended` disables everything off-route.
  useEffect(() => {
    if (!running || step === null) return;
    const cleanups: (() => void)[] = [];
    for (const trigger of triggersOf(step)) {
      if (trigger.kind === "dom") {
        if (paused) continue;
        const selector = trigger.selector ?? step.target;
        if (!selector) continue;
        const listener = (event: Event) => {
          const element = event.target instanceof Element ? event.target : null;
          if (!element || element.closest("[data-walkthrough-card]")) return;
          if (element.closest(selector)) advance();
        };
        document.addEventListener(trigger.event, listener, true);
        cleanups.push(() =>
          document.removeEventListener(trigger.event, listener, true),
        );
      } else if (trigger.kind === "window") {
        const listener = () => advance();
        window.addEventListener(trigger.event, listener);
        cleanups.push(() =>
          window.removeEventListener(trigger.event, listener),
        );
      }
    }
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [running, paused, step, advance]);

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
    if (reached) advance();
  }, [active, step, location, index, advance]);

  // A step whose target never came: skip it when it says so.
  useEffect(() => {
    if (active && target.missing && step?.ifMissing === "skip") advance();
  }, [active, target.missing, step, advance]);

  // Bring the target into view once per step.
  const scrolledFor = useRef<string | null>(null);
  const stepKey = `${state.status}:${index}`;
  useEffect(() => {
    const element = target.element;
    if (!active || !element || scrolledFor.current === stepKey) {
      return;
    }
    scrolledFor.current = stepKey;
    const rect = element.getBoundingClientRect();
    const height = window.innerHeight;
    const shows =
      rect.top >= 0 && rect.top <= height - Math.min(rect.height, height * 0.4);
    if (!shows && typeof element.scrollIntoView === "function") {
      element.scrollIntoView({
        block: rect.height > window.innerHeight ? "start" : "center",
        inline: "nearest",
        behavior: reducedMotion ? "auto" : "smooth",
      });
    }
  }, [active, target.element, stepKey, reducedMotion]);

  const shown =
    active &&
    step !== null &&
    (!step.target || target.box !== null || target.missing) &&
    !(target.missing && step.ifMissing === "skip");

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
  }, [shown, index, viewport.width, dialogOverlayHost]);

  // Each new step (and every portal-host transition, e.g. returning to the page after a modal
  // dialog closes) takes focus to the mounted card so focus never falls to <body>.
  const focusedFor = useRef<string | null>(null);
  const focusKey = `${stepKey}:${dialogOverlayHost ? "dialog" : "body"}`;
  useEffect(() => {
    if (!shown || focusedFor.current === focusKey) return;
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
  }, [shown, focusKey, dialogOverlayHost]);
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
    const fallback =
      document.querySelector<HTMLElement>("[data-tour-trigger]") ??
      document.querySelector<HTMLElement>("main");
    if (fallback) {
      if (!fallback.hasAttribute("tabindex") && fallback.tagName === "MAIN") {
        fallback.tabIndex = -1;
      }
      fallback.focus({ preventScroll: true });
    }
  }, [target.element]);

  if (!mounted || !shown || step === null) return null;

  const box = target.box;
  let cardStyle: CSSProperties;
  if (viewport.width < DOCK_BELOW_PX) {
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
      ...(targetLow ? { top: EDGE_PX } : { bottom: EDGE_PX }),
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
    dispatch({ type: "skip" });
  }

  function back() {
    if (index <= 0) return;
    const prevStep = steps[index - 1];
    waitClearForRef.current = index - 1;
    if (step && prevStep) onBack?.(step, prevStep);
    dispatch({ type: "back" });
  }

  function next() {
    waitClearForRef.current = null;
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

  return createPortal(
    <>
      {box && (
        <div
          aria-hidden="true"
          data-walkthrough-ring=""
          className="pointer-events-none fixed z-[69] rounded-card outline-2 outline-accent outline-solid motion-safe:animate-pop-in"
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
        className={`fixed z-[70] flex flex-col gap-2 rounded-card border border-border-strong bg-surface-elevated p-4 text-ink-primary outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-safe:animate-pop-in ${
          viewport.width < DOCK_BELOW_PX ? "" : "w-[22rem]"
        }`}
        style={cardStyle}
      >
        <div className="flex items-center justify-between gap-2">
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
        <h2 id={titleId} className="text-label font-semibold text-balance">
          {step.title}
        </h2>
        <div
          id={bodyId}
          className="text-sm leading-5 text-pretty text-ink-secondary"
        >
          {step.body}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span aria-hidden="true" className="mr-auto flex gap-1">
            {steps.map((item, dot) => (
              <span
                key={item.id}
                className={`size-1.5 rounded-pill ${
                  dot === index ? "bg-accent" : "bg-border-strong"
                }`}
              />
            ))}
          </span>
          {last && finishExtra}
          {index > 0 && (
            <Button variant="secondary" size="sm" onClick={back}>
              Back
            </Button>
          )}
          <Button size="sm" onClick={next}>
            {last ? finishLabel : (step.nextLabel ?? "Next")}
          </Button>
        </div>
      </div>
    </>,
    portalTarget,
  );
}
