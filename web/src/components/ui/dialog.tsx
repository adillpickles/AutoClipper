"use client";

import {
  useEffect,
  useRef,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  // A <details> element's summary is a Tab stop (the clip pop-up's "Details").
  "details > summary:first-of-type",
  // Media with native controls is a Tab stop in every browser (the highlights player).
  "video[controls]",
  "audio[controls]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** The elements Tab can reach inside `root`, in DOM order. */
export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) => !element.hasAttribute("inert") && !element.closest("[inert]"),
  );
}

/**
 * A modal dialog: a scrim, a panel that keeps keyboard focus inside it, Escape to close, and
 * focus returned to whatever opened it. Clicking the scrim does not close it, so a stray
 * click never throws away edits.
 *
 * `variant="bare"` drops the panel's surface and border and darkens the scrim, so the content
 * floats on it. On a phone it fills the screen on the page's own background instead.
 *
 * `variant="media"` is one card for big media (the clip pop-up): from 1024px it's a panel as wide
 * as its content (so the card you see is the box that's centred, at any size) on the darker
 * scrim, capped to the screen with its content left to scroll inside; below that it fills the
 * screen. `size` doesn't apply to it.
 */
export function Dialog({
  labelledBy,
  describedBy,
  onClose,
  initialFocus,
  size = "md",
  variant = "panel",
  className = "",
  children,
}: {
  labelledBy: string;
  describedBy?: string;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  size?: "md" | "lg";
  variant?: "panel" | "bare" | "media";
  className?: string;
  children: ReactNode;
}) {
  const bare = variant === "bare";
  const media = variant === "media";
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Kept in a ref so parent rerenders never restart the effects below.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    (initialFocus?.current ?? panelRef.current)?.focus();

    // Focus must never rest outside the panel while the dialog is open. When the focused
    // control is removed (a button replaced by progress, say), browsers drop focus to <body>
    // without any event, so Tab is guarded at the document level as well.
    function pullFocusIn() {
      const panel = panelRef.current;
      if (!panel) return;
      (focusableWithin(panel)[0] ?? panel).focus();
    }
    // A popover or menu opened from inside the panel is portaled to <body>, but it belongs to
    // the dialog: focus in it stays there (an (i) tip, the Share menu).
    const outside = (target: EventTarget | null) => {
      const panel = panelRef.current;
      if (panel === null || !(target instanceof Node)) return panel !== null;
      if (panel.contains(target)) return false;
      const element = target instanceof Element ? target : target.parentElement;
      // `data-floating-panel`: set on `Popover` and `Menu` panels.
      return element?.closest("[data-floating-panel]") == null;
    };

    // Escape closes from anywhere, even when focus has left the panel.
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        closeRef.current();
      } else if (event.key === "Tab" && outside(document.activeElement)) {
        event.preventDefault();
        pullFocusIn();
      }
    };
    const focusin = (event: FocusEvent) => {
      if (outside(event.target)) pullFocusIn();
    };
    window.addEventListener("keydown", keydown);
    document.addEventListener("focusin", focusin);

    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", keydown);
      document.removeEventListener("focusin", focusin);
      document.body.style.overflow = overflow;
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
    // Runs once per mount: the dialog takes focus when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !panelRef.current) return;
    const items = focusableWithin(panelRef.current);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!items.includes(active as HTMLElement)) {
      // Focus sits on the panel or a non-tabbable region inside it.
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      className={`fixed inset-0 z-50 flex justify-center ${
        bare
          ? "items-center"
          : media
            ? "items-center lg:p-6"
            : "items-end sm:items-center sm:p-6"
      }`}
    >
      <div
        aria-hidden="true"
        className={`absolute inset-0 motion-safe:animate-scrim-in ${
          bare || media ? "bg-scrim-strong" : "bg-scrim"
        }`}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className={`relative flex flex-col focus:outline-none motion-safe:animate-dialog-in ${
          media
            ? DIALOG_MEDIA_CLASS
            : `w-full ${PANEL_CLASS[bare ? "bare" : "panel"]}`
        } ${media ? "" : size === "lg" ? "sm:max-w-2xl" : "sm:max-w-lg"} ${className}`}
      >
        {children}
      </div>
    </div>
  );
}

const PANEL_CLASS: Record<"panel" | "bare", string> = {
  bare: "h-dvh overflow-y-auto bg-surface-canvas p-4 sm:h-auto sm:max-h-[min(94dvh,56rem)] sm:bg-transparent sm:p-6",
  panel:
    "max-h-[92dvh] overflow-hidden rounded-t-large border border-border-strong bg-surface-panel sm:max-h-[min(88dvh,52rem)] sm:rounded-large",
};

/** The `media` card: the whole screen below 1024px, a card as wide as its content from there. */
export const DIALOG_MEDIA_CLASS =
  "h-dvh w-full overflow-y-auto bg-surface-canvas lg:h-auto lg:max-h-[min(94dvh,56rem)] lg:w-auto lg:max-w-full lg:overflow-hidden lg:rounded-large lg:border lg:border-border-strong lg:bg-surface-panel";

/** Title bar of a dialog, with the close control on the right. */
export function DialogHeader({
  titleId,
  title,
  description,
  descriptionId,
  onClose,
  closeLabel = "Close",
}: {
  titleId: string;
  title: ReactNode;
  description?: ReactNode;
  descriptionId?: string;
  onClose: () => void;
  closeLabel?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4 px-5 pt-5 pb-3 sm:px-6">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={titleId} className="text-base font-semibold text-ink-primary">
          {title}
        </h2>
        {description && (
          <p
            id={descriptionId}
            className="text-sm text-pretty text-ink-secondary"
          >
            {description}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        className="-mt-1 -mr-2 inline-flex size-8 shrink-0 items-center justify-center rounded-pill text-ink-secondary transition-colors hover:bg-surface-control hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
      >
        <svg
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
          className="size-4"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <path d="M5 5l10 10M15 5L5 15" />
        </svg>
      </button>
    </div>
  );
}
