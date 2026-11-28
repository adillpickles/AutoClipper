"use client";

import type { MouseEvent } from "react";

export function SkipLink({ targetId = "main-content" }: { targetId?: string }) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    const target =
      document.getElementById(targetId) ?? document.querySelector("main");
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
