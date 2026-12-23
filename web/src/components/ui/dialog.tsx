"use client";

import { useEffect, useRef, type ReactNode, type RefObject } from "react";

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

interface DialogEntry {
  modal: HTMLElement;
  panel: HTMLElement;
  host: HTMLElement;
}

const dialogStack: DialogEntry[] = [];
const dialogListeners = new Set<() => void>();

function notifyDialogs(): void {
  for (const listener of dialogListeners) listener();
}

function pushDialog(entry: DialogEntry): void {
  dialogStack.push(entry);
  notifyDialogs();
}

function popDialog(modal: HTMLElement): void {
  const index = dialogStack.findIndex((item) => item.modal === modal);
  if (index >= 0) {
    dialogStack.splice(index, 1);
    notifyDialogs();
  }
}

function isTopDialog(modal: HTMLElement): boolean {
  return (
    dialogStack.length > 0 &&
    dialogStack[dialogStack.length - 1].modal === modal
  );
}

/** Subscribe to active modal dialog changes (used by `<Walkthrough>` to stay inside `aria-modal`). */
export function subscribeActiveDialog(listener: () => void): () => void {
  dialogListeners.add(listener);
  return () => dialogListeners.delete(listener);
}

/** The overlay portal host inside the topmost open `<Dialog>`, or null when none is open. */
export function activeDialogOverlayHost(): HTMLElement | null {
  return dialogStack.length > 0
    ? dialogStack[dialogStack.length - 1].host
    : null;
}

/** The panel of the topmost open `<Dialog>`, or null when none is open (for focus restoration). */
export function activeDialogPanel(): HTMLElement | null {
  return dialogStack.length > 0
    ? dialogStack[dialogStack.length - 1].panel
    : null;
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
 *
 * `variant="screen"` is the whole window (the welcome screen): no scrim and no entrance of its
 * own, so the page behind never shows through. `size` doesn't apply to it either.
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
  variant?: "panel" | "bare" | "media" | "screen";
  className?: string;
  children: ReactNode;
}) {
  const bare = variant === "bare";
  const media = variant === "media";
  const screen = variant === "screen";
  const modalRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const overlayHostRef = useRef<HTMLDivElement | null>(null);
  // Kept in a ref so parent rerenders never restart the effects below.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const modal = modalRef.current;
    const panel = panelRef.current;
    const host = overlayHostRef.current;
    if (!modal || !panel || !host) return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    pushDialog({ modal, panel, host });
    (initialFocus?.current ?? modal).focus();

    // Focus must never rest outside the active modal while it is open. When a focused control
    // is removed (a button replaced by progress, say), browsers drop focus to <body> without
    // any event, so Tab is guarded at the window level as well.
    function pullFocusIn() {
      if (!modal || !panel) return;
      (focusableWithin(panel)[0] ?? focusableWithin(modal)[0] ?? modal).focus();
    }
    // A popover or menu opened from inside the panel may be portaled to <body>, but it belongs
    // to the dialog: focus in it stays there (an (i) tip, the Share menu). Coach marks portaled
    // into `overlayHostRef` are already inside `modal`.
    const outside = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return true;
      if (modal.contains(target)) return false;
      const element = target instanceof Element ? target : target.parentElement;
      // `data-floating-panel`: set on `Popover` and `Menu` panels.
      return element?.closest("[data-floating-panel]") == null;
    };

    const keydown = (event: globalThis.KeyboardEvent) => {
      if (!isTopDialog(modal) || event.defaultPrevented) return;
      if (event.key === "Escape") {
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const active = document.activeElement;
      if (outside(active)) {
        event.preventDefault();
        pullFocusIn();
        return;
      }
      if (!modal.contains(active)) return;
      const items = focusableWithin(modal);
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (!items.includes(active as HTMLElement)) {
        // Focus sits on the modal root, the panel, or an un-tabbable container inside the modal
        // (such as a focused coach card with tabIndex={-1} whose own buttons are in `items`).
        event.preventDefault();
        if (
          active instanceof HTMLElement &&
          active !== modal &&
          active !== panel
        ) {
          const inside = items.filter((item) => active.contains(item));
          if (inside.length > 0) {
            if (event.shiftKey) {
              const before = items.indexOf(inside[0]) - 1;
              (before >= 0 ? items[before] : last).focus();
            } else {
              inside[0].focus();
            }
            return;
          }
        }
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    const focusin = (event: FocusEvent) => {
      if (!isTopDialog(modal)) return;
      if (outside(event.target)) pullFocusIn();
    };
    window.addEventListener("keydown", keydown);
    document.addEventListener("focusin", focusin);

    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", keydown);
      document.removeEventListener("focusin", focusin);
      popDialog(modal);
      if (dialogStack.length === 0) {
        document.body.style.overflow = overflow;
      }
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
    // Runs once per mount: the dialog takes focus when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      tabIndex={-1}
      className={`fixed inset-0 z-50 flex justify-center focus:outline-none ${
        screen
          ? "items-center"
          : bare
            ? "items-center pt-(--window-top)"
            : media
              ? "items-center pt-(--window-top) lg:px-6 lg:pt-[max(1.5rem,var(--window-top))] lg:pb-6"
              : "items-end pt-(--window-top) sm:items-center sm:px-6 sm:pt-[max(1.5rem,var(--window-top))] sm:pb-6"
      }`}
    >
      {!screen && (
        <div
          aria-hidden="true"
          className={`absolute inset-0 motion-safe:animate-scrim-in ${
            bare || media ? "bg-scrim-strong" : "bg-scrim"
          }`}
        />
      )}
      <div
        ref={panelRef}
        className={`window-no-drag relative flex flex-col ${
          screen
            ? "size-full overflow-hidden bg-surface-canvas"
            : media
              ? `motion-safe:animate-dialog-in ${DIALOG_MEDIA_CLASS}`
              : `w-full motion-safe:animate-dialog-in ${PANEL_CLASS[bare ? "bare" : "panel"]} ${
                  size === "lg" ? "sm:max-w-2xl" : "sm:max-w-lg"
                }`
        } ${className}`}
      >
        {children}
      </div>
      {/* AutoClipper's own window still moves by its top row, above the panel. */}
      <div
        aria-hidden="true"
        className="window-drag absolute inset-x-0 top-0 h-(--window-top)"
      />
      {/* Portaled overlays belonging to the active modal (like walkthrough coach cards) mount
          here: inside `aria-modal="true"` and its Tab trap, outside the panel's `overflow-hidden`
          and entrance `transform`. */}
      <div ref={overlayHostRef} data-dialog-overlay-host="" />
    </div>
  );
}

const PANEL_CLASS: Record<"panel" | "bare", string> = {
  bare: "h-[calc(100dvh-var(--window-top))] overflow-y-auto bg-surface-canvas p-4 sm:h-auto sm:max-h-[min(94dvh,100dvh-var(--window-top)-1.5rem,56rem)] sm:bg-transparent sm:p-6",
  panel:
    "max-h-[92dvh] overflow-hidden rounded-t-large border border-border-strong bg-surface-panel sm:max-h-[min(88dvh,100dvh-var(--window-top)-1.5rem,52rem)] sm:rounded-large",
};

/** The `media` card: the whole screen below 1024px, a card as wide as its content from there. */
export const DIALOG_MEDIA_CLASS =
  "h-[calc(100dvh-var(--window-top))] w-full overflow-y-auto bg-surface-canvas lg:h-auto lg:max-h-[min(94dvh,100dvh-var(--window-top)-1.5rem,56rem)] lg:w-auto lg:max-w-full lg:overflow-hidden lg:rounded-large lg:border lg:border-border-strong lg:bg-surface-panel";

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
        data-dialog-close=""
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
