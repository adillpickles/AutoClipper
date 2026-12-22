// A guided walkthrough's steps and state (#347), kept free of React so they're easy to test and
// to reuse (in-app onboarding, #355). A walkthrough is a list of `WalkthroughStep`s, data only:
// what to point at, what to say, and what moves it on. `walkthroughReducer` is the whole state
// machine; `<Walkthrough>` (walkthrough.tsx) draws the current step over the page.

import type { ReactNode } from "react";

import type { FloatingSide } from "@/components/ui/floating";

/** Where the app is: the step triggers that watch navigation read it. */
export interface WalkthroughLocation {
  pathname: string;
  /** The query string, without `?`. */
  search: string;
}

/**
 * Something that moves a step on by itself, so the visitor can do the thing instead of pressing
 * Next:
 *
 * - `dom`: a DOM event (`click`, `play`, `change`, ...) on an element matching `selector`, or on
 *   the step's target when there's none. Listened for on the document while capturing, so it
 *   fires even when the app stops the event.
 * - `appears`: an element matching `selector` is on the page (a panel opened, a dialog shown).
 * - `window`: a `CustomEvent` of that name on `window` (the app announcing something).
 * - `page`: the location matches (the visitor went to the next page).
 */
export type AdvanceTrigger =
  | { kind: "dom"; event: string; selector?: string }
  | { kind: "appears"; selector: string }
  | { kind: "window"; event: string }
  | { kind: "page"; matches: (location: WalkthroughLocation) => boolean };

/** A trigger that marks an action step done without moving on (see `WalkthroughAction`). */
export type DoneTrigger =
  | { kind: "dom"; event: string; selector?: string }
  | { kind: "window"; event: string };

/**
 * A step the visitor has to do, not just read: Next stays off, with `hint` where the key hints
 * sit ("Press play to continue"), and the target pulses until it's done. Done is one of the
 * step's `advanceOn` triggers (which also moves on), one of `doneOn` (which only unlocks Next),
 * or `isDone()` (checked every frame: the clip is already playing). Skip always works.
 */
export interface WalkthroughStepAction {
  hint: string;
  doneOn?: DoneTrigger | readonly DoneTrigger[];
  isDone?: () => boolean;
  /** The title once done (the Export step reads "Download your clip" after the export). */
  doneTitle?: string;
  doneBody?: ReactNode;
}

export interface WalkthroughStep {
  /** Stable and unique within the walkthrough (tests and analytics read it). */
  id: string;
  title: string;
  body: ReactNode;
  /**
   * CSS selector of the element the step points at; the first visible match is used. A list
   * tries each selector in turn (the colour swatches once the panel is open, else the Captions
   * button). Leave it out for a step shown in the middle of the screen.
   */
  target?: string | readonly string[];
  /**
   * What stays lit while the rest of the page dims: the target by default, or every visible
   * match of this selector (one box around them all).
   */
  spotlight?: string;
  /** Make the visitor do the thing before Next (see `WalkthroughStepAction`). */
  action?: WalkthroughStepAction;
  /** The side of the target the card prefers; it flips when there's no room. Default `bottom`. */
  placement?: FloatingSide;
  /** What moves the step on besides Next (any of them). */
  advanceOn?: AdvanceTrigger | readonly AdvanceTrigger[];
  /**
   * When an `advanceOn` trigger fires, the card stays on the step just done for a calm pause,
   * ticked, with a thin accent fill across its bottom, so the visitor sees it worked; the next step
   * shows after that (`REST_MS` by default). `ms` makes that longer (watching a clip), `endsEarly`
   * ends it sooner once it holds (the clip paused), and `keepSpotlight` keeps this step's
   * spotlight meanwhile, so what they watch stays lit while the rest stays dim.
   */
  restAfter?: {
    ms: number;
    endsEarly?: () => boolean;
    keepSpotlight?: boolean;
  };
  /**
   * What Next does before moving on: `true` clicks the target (Next opens the clip it points
   * at), a selector clicks its first match inside the target (in the page when the step has no
   * target on screen).
   */
  nextClicks?: true | string;
  /** Explicit action Next runs before advancing (for cross-view actions like opening a clip). */
  onNext?: () => void;
  /** Next's label; the last step's is the walkthrough's `finishLabel`. */
  nextLabel?: string;
  /**
   * When the target isn't on the page after `waitMs`: `show` the card in the middle (the
   * default; its text still says what to do) or `skip` the step.
   */
  ifMissing?: "show" | "skip";
  /** How long to wait for the target before `ifMissing` applies. Default 2500 ms. */
  waitMs?: number;
}

export const DEFAULT_WAIT_MS = 2500;

/**
 * How long the card stays on the step the visitor just did (with its pause fill across the bottom)
 * before the next step shows.
 */
export const REST_MS = 900;

/** The selectors a step's `target` tries, in order. */
export function targetSelectors(step: WalkthroughStep): readonly string[] {
  if (!step.target) return [];
  return typeof step.target === "string" ? [step.target] : step.target;
}

/** An action step's `doneOn` triggers as a list. */
export function doneTriggersOf(step: WalkthroughStep): readonly DoneTrigger[] {
  const doneOn = step.action?.doneOn;
  if (!doneOn) return [];
  return Array.isArray(doneOn)
    ? (doneOn as readonly DoneTrigger[])
    : [doneOn as DoneTrigger];
}

/** The triggers of a step as a list. */
export function triggersOf(step: WalkthroughStep): readonly AdvanceTrigger[] {
  if (!step.advanceOn) return [];
  return Array.isArray(step.advanceOn)
    ? (step.advanceOn as readonly AdvanceTrigger[])
    : [step.advanceOn as AdvanceTrigger];
}

/**
 * `idle` before it starts, `running` while a step shows, `finished` after the last step,
 * `skipped` when the visitor left it early.
 */
export type WalkthroughStatus = "idle" | "running" | "finished" | "skipped";

export interface WalkthroughState {
  status: WalkthroughStatus;
  /** The step showing (or last shown). */
  index: number;
}

export const IDLE: WalkthroughState = { status: "idle", index: 0 };

export type WalkthroughAction =
  /** Start, at the first step or `index`. */
  | { type: "start"; index?: number }
  /** Next (finishes after the last step). */
  | { type: "next" }
  | { type: "back" }
  /** Leave it early. */
  | { type: "skip" }
  /** Start over at the first step, whatever the state. */
  | { type: "restart" }
  | { type: "goTo"; index: number }
  /**
   * A trigger of step `index` fired, or its target is missing and it skips: moves on only if
   * that step still shows, so a late trigger never skips the step after it.
   */
  | { type: "advanceFrom"; index: number };

function clampIndex(index: number, count: number): number {
  return Math.min(Math.max(0, Math.trunc(index)), Math.max(0, count - 1));
}

/** The walkthrough's state machine over `count` steps. */
export function walkthroughReducer(
  state: WalkthroughState,
  action: WalkthroughAction,
  count: number,
): WalkthroughState {
  if (count <= 0) return state.status === "idle" ? state : IDLE;
  switch (action.type) {
    case "start":
      return { status: "running", index: clampIndex(action.index ?? 0, count) };
    case "restart":
      return { status: "running", index: 0 };
    case "skip":
      return state.status === "running"
        ? { status: "skipped", index: state.index }
        : state;
    case "goTo":
      return state.status === "running"
        ? { status: "running", index: clampIndex(action.index, count) }
        : state;
    case "back":
      return state.status === "running"
        ? { status: "running", index: Math.max(0, state.index - 1) }
        : state;
    case "advanceFrom":
      if (state.status !== "running" || state.index !== action.index) {
        return state;
      }
      return advance(state, count);
    case "next":
      return state.status === "running" ? advance(state, count) : state;
  }
}

function advance(state: WalkthroughState, count: number): WalkthroughState {
  return state.index >= count - 1
    ? { status: "finished", index: state.index }
    : { status: "running", index: state.index + 1 };
}

/** A stored state, or null when `raw` isn't one (an old or hand-edited value). */
export function parseWalkthroughState(
  raw: string | null,
  count: number,
): WalkthroughState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<WalkthroughState>;
    const statuses: readonly WalkthroughStatus[] = [
      "idle",
      "running",
      "finished",
      "skipped",
    ];
    if (
      typeof value.index !== "number" ||
      !statuses.includes(value.status as WalkthroughStatus)
    ) {
      return null;
    }
    return {
      status: value.status as WalkthroughStatus,
      index: clampIndex(value.index, count),
    };
  } catch {
    return null;
  }
}
