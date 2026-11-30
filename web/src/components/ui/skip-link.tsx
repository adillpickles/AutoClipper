"use client";

import type { MouseEvent } from "react";

/** Whether the element is laid out (not inside a hidden page or a `display: none` subtree). */
function isRendered(element: Element): boolean {
  return element.getClientRects().length > 0;
}

/** The first of `elements` on screen, else the first one. */
function shown<T extends Element>(elements: T[]): T | null {
  return elements.find(isRendered) ?? elements[0] ?? null;
}

/**
 * "Skip to main content", the first Tab stop. It focuses the page's `<main>`: the one on screen,
 * since Next keeps pages it left mounted but hidden (`MainContent` drops their id, and this
 * skips any older page that still has one).
 */
export function SkipLink({ targetId = "main-content" }: { targetId?: string }) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    const target =
      shown(
        Array.from(
          document.querySelectorAll<HTMLElement>(`[id="${targetId}"]`),
        ),
      ) ?? shown(Array.from(document.querySelectorAll<HTMLElement>("main")));
    if (!target) return;
    event.preventDefault();
    if (!target.hasAttribute("tabindex")) {
      target.setAttribute("tabindex", "-1");
    }
    target.focus();
  }

  return (
    <a
      href={`#${targetId}`}
      onClick={handleClick}
      className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[80] focus:rounded-pill focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-primary-ink focus:outline-2 focus:outline-offset-2 focus:outline-focus-ring"
    >
      Skip to main content
    </a>
  );
}
