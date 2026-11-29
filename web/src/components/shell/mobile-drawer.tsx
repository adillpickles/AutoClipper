"use client";

import { useEffect, useRef, type KeyboardEvent } from "react";

import { focusableWithin } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { CloseIcon } from "@/components/ui/icons";

import { SidebarContent } from "./sidebar";

export const MOBILE_DRAWER_ID = "mobile-navigation";

/**
 * The sidebar as an off-canvas drawer below 768px, opened from the top bar's menu button. It's
 * a modal: focus moves in and stays in, Escape or a tap on the scrim closes it, following a
 * link closes it, and focus returns to the menu button.
 */
export function MobileDrawer({ onClose }: { onClose: () => void }) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const panel = panelRef.current;
    if (panel) (focusableWithin(panel)[0] ?? panel).focus();

    function keydown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") closeRef.current();
    }
    // Widening the window past the breakpoint leaves no drawer to close.
    const desktop = window.matchMedia?.("(min-width: 768px)");
    function onDesktop(event: MediaQueryListEvent) {
      if (event.matches) closeRef.current();
    }
    window.addEventListener("keydown", keydown);
    desktop?.addEventListener("change", onDesktop);
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", keydown);
      desktop?.removeEventListener("change", onDesktop);
      document.body.style.overflow = overflow;
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, []);

  function trapTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !panelRef.current) return;
    const items = focusableWithin(panelRef.current);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 md:hidden">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="absolute inset-0 bg-scrim motion-safe:animate-scrim-in"
      />
      <div
        ref={panelRef}
        id={MOBILE_DRAWER_ID}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        tabIndex={-1}
        onKeyDown={trapTab}
        className="absolute inset-y-0 left-0 flex w-64 max-w-[85vw] flex-col bg-surface-sidebar focus:outline-none motion-safe:animate-drawer-in"
      >
        <div className="absolute top-2 right-2 z-10">
          <IconButton
            label="Close navigation"
            tooltip={false}
            onClick={onClose}
          >
            <CloseIcon />
          </IconButton>
        </div>
        <nav aria-label="Primary" className="flex-1 overflow-y-auto">
          <SidebarContent mode="drawer" onNavigate={onClose} />
        </nav>
      </div>
    </div>
  );
}
