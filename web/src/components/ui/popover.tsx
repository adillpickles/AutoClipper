"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { createPortal } from "react-dom";

import { focusableWithin } from "./dialog";
import {
  useDismiss,
  useFloatingPosition,
  useMounted,
  type FloatingAlign,
  type FloatingSide,
} from "./floating";

const PopoverCloseContext = createContext<(restoreFocus?: boolean) => void>(
  () => {},
);

/** Inside a `Popover`: a function that closes it and returns focus to its trigger. */
export function usePopoverClose(): () => void {
  const close = useContext(PopoverCloseContext);
  return () => close(true);
}

/** Props to spread on the element that opens a popover or menu. */
export interface FloatingTriggerProps {
  ref: Ref<HTMLButtonElement>;
  onClick: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  "aria-expanded": boolean;
  "aria-controls": string | undefined;
  "aria-haspopup": "dialog" | "menu";
}

export const FLOATING_PANEL =
  "invisible fixed top-0 left-0 z-[60] rounded-card border border-border-strong bg-surface-elevated text-ink-primary data-placed:visible motion-safe:animate-pop-in focus:outline-none";

/** The control a panel focuses when it opens: its first one that isn't an (i) (`InfoTip`). */
export function initialFocus(panel: HTMLElement): HTMLElement | null {
  return (
    focusableWithin(panel).find(
      (element) => !element.hasAttribute("data-info-tip"),
    ) ?? null
  );
}

/** After focus leaves a portal panel by Tab, continue from its trigger in page order. */
export function returnFocusForTab(
  trigger: HTMLElement | null,
  event: KeyboardEvent<HTMLElement>,
) {
  if (!trigger) return;
  trigger.focus();
  // Shift+Tab stays on the trigger; Tab goes on from it (the browser's default action now
  // starts at the trigger, which we just focused).
  if (event.shiftKey) event.preventDefault();
}

/**
 * A non-modal popover anchored to its trigger: it takes focus when it opens, closes on Escape,
 * on a click outside or when Tab leaves it, and gives focus back to the trigger. Use it for
 * small panels (a picker, the setup checks, an InfoTip); use `Menu` for lists of actions and
 * `Dialog` for anything that needs the user's full attention.
 *
 * Controlled with `open` and `onOpenChange`, or uncontrolled. Content can close it with
 * `usePopoverClose()`.
 */
export function Popover({
  trigger,
  label,
  side = "bottom",
  align = "start",
  open: openProp,
  onOpenChange,
  className = "",
  children,
}: {
  trigger: (props: FloatingTriggerProps) => ReactNode;
  /** The popover's accessible name. */
  label: string;
  side?: FloatingSide;
  align?: FloatingAlign;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  const mounted = useMounted();
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const setOpen = useCallback(
    (next: boolean) => {
      if (openProp === undefined) setOpenState(next);
      onOpenChange?.(next);
    },
    [openProp, onOpenChange],
  );

  const close = useCallback(
    (restoreFocus = true) => {
      setOpen(false);
      if (restoreFocus) triggerRef.current?.focus();
    },
    [setOpen],
  );

  useFloatingPosition(open, triggerRef, panelRef, side, align, 8);
  useDismiss(open, [triggerRef, panelRef], (reason) =>
    close(reason === "escape"),
  );

  // Move focus into the panel once it's placed (an unplaced panel is invisible, and invisible
  // elements can't take focus): to its first real control, past any (i) help buttons, or to the
  // panel itself when it has nothing else.
  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    (initialFocus(panel) ?? panel).focus({ preventScroll: true });
  }, [open, mounted]);

  function handlePanelKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !panelRef.current) return;
    // Keys from a nested popover (a portal, so React bubbles them here) are its own business.
    if (!panelRef.current.contains(event.target as Node)) return;
    const items = focusableWithin(panelRef.current);
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const leaving =
      items.length === 0 ||
      (event.shiftKey ? active === first : active === last);
    if (leaving) {
      setOpen(false);
      returnFocusForTab(triggerRef.current, event);
    }
  }

  return (
    <>
      {trigger({
        ref: triggerRef,
        onClick: () => setOpen(!open),
        "aria-expanded": open,
        "aria-controls": open ? id : undefined,
        "aria-haspopup": "dialog",
      })}
      {mounted &&
        open &&
        createPortal(
          <div
            ref={panelRef}
            id={id}
            role="dialog"
            aria-label={label}
            data-floating-panel=""
            tabIndex={-1}
            onKeyDown={handlePanelKeyDown}
            className={`${FLOATING_PANEL} p-3 ${className}`}
          >
            <PopoverCloseContext.Provider value={close}>
              {children}
            </PopoverCloseContext.Provider>
          </div>,
          document.body,
        )}
    </>
  );
}
