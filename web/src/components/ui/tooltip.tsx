"use client";

import {
  cloneElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { useFloatingPosition, useMounted, type FloatingSide } from "./floating";

const OPEN_DELAY_MS = 350;

function isFocusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    // Older engines (and jsdom) without :focus-visible: treat any focus as keyboard focus.
    return true;
  }
}

/**
 * A short label shown next to a control on hover (after a short delay) and on keyboard focus,
 * dismissed with Escape (only the tooltip, never a popover or dialog it sits in). It repeats a
 * name the control already has (an icon button's `aria-label`), so it's hidden from assistive
 * tech unless `describe` is set, in which case the trigger gets `aria-describedby` pointing at
 * it.
 *
 * The child must be a single element that takes a ref-free DOM role (a button or a link); the
 * tooltip listens on a `display: contents` wrapper and measures the child.
 */
export function Tooltip({
  content,
  side = "top",
  disabled = false,
  describe = false,
  children,
}: {
  content: ReactNode;
  side?: FloatingSide;
  disabled?: boolean;
  /** Link the tooltip to the trigger as its description (for text the trigger doesn't have). */
  describe?: boolean;
  children: ReactElement<{ "aria-describedby"?: string }>;
}) {
  const id = useId();
  const mounted = useMounted();
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLSpanElement | null>(null);
  const anchorRef = useRef<Element | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const visible = open && !disabled;
  useFloatingPosition(visible, anchorRef, panelRef, side, "center", 8);

  useEffect(() => {
    if (!visible) return;
    // A visible tooltip is the topmost layer: Escape closes it and nothing else. Listening in
    // the capture phase runs before the popovers, menus and dialogs underneath (which listen
    // while bubbling), and stopping the event keeps them open until the next Escape.
    function keydown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
    }
    document.addEventListener("keydown", keydown, true);
    return () => document.removeEventListener("keydown", keydown, true);
  }, [visible]);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  function show(delay: number) {
    anchorRef.current = wrapperRef.current?.firstElementChild ?? null;
    clearTimeout(timerRef.current);
    if (delay === 0) setOpen(true);
    else timerRef.current = setTimeout(() => setOpen(true), delay);
  }

  function hide() {
    clearTimeout(timerRef.current);
    setOpen(false);
  }

  const trigger =
    describe && !disabled
      ? cloneElement(children, {
          "aria-describedby":
            [children.props["aria-describedby"], id]
              .filter(Boolean)
              .join(" ") || undefined,
        })
      : children;

  return (
    <span
      ref={wrapperRef}
      className="contents"
      onMouseEnter={() => show(OPEN_DELAY_MS)}
      onMouseLeave={hide}
      onFocus={(event) => {
        if (isFocusVisible(event.target)) show(0);
      }}
      onBlur={hide}
      onClick={hide}
    >
      {trigger}
      {describe && !disabled && (
        <span id={id} className="sr-only">
          {content}
        </span>
      )}
      {mounted &&
        visible &&
        createPortal(
          <div
            ref={panelRef}
            role="tooltip"
            aria-hidden="true"
            className="pointer-events-none invisible fixed top-0 left-0 z-[70] max-w-64 rounded-control border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-ink-primary data-placed:visible motion-safe:animate-pop-in"
          >
            {content}
          </div>,
          document.body,
        )}
    </span>
  );
}
