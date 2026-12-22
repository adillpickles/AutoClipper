"use client";

// Settings' sections as a navigation column beside them (a labelled strip above them on phones).
// The column has its own caption and hairline, and larger, heavier type than the page's lists, so it
// reads as the page's menu rather than as part of the Profiles list. A link jumps to its section, and
// the section in view is marked with the accent, so Help is one tap away however long the page is.

import { useEffect, useId, useRef, useState } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

export interface SettingsGroup {
  /** The id of the group's element on the page. */
  id: string;
  label: string;
}

/** How far below the window's top a group counts as reached (past the sticky top bar). */
const REACHED_PX = 120;

/** What a user scrolls with: the wheel, a finger, the scrollbar (a press) or the keys. */
const USER_SCROLL = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

/** The group in view: the last one whose top has passed `REACHED_PX`, or the last at the end. */
export function groupInView(tops: readonly number[], atEnd: boolean): number {
  if (tops.length === 0) return -1;
  if (atEnd) return tops.length - 1;
  let current = 0;
  tops.forEach((top, i) => {
    if (top <= REACHED_PX) current = i;
  });
  return current;
}

/** A section link: the current one gets the nav accent and a bar on its left edge. */
function linkClass(on: boolean): string {
  return `relative flex min-h-10 items-center rounded-control px-3 text-base whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none ${
    on
      ? "bg-accent-soft font-semibold text-ink-primary before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-pill before:bg-accent"
      : "font-medium text-ink-secondary hover:bg-surface-control hover:text-ink-primary"
  } ${FOCUS_RING}`;
}

export function SettingsNav({ groups }: { groups: readonly SettingsGroup[] }) {
  const reduced = usePrefersReducedMotion();
  const headingId = useId();
  const [fadeRef, fadeStyle] = useEdgeFade<HTMLUListElement>();
  const [active, setActive] = useState(groups[0]?.id ?? "");
  // A clicked section near the page's end can't reach the top, so by position the last one would
  // be marked instead. The clicked one stays marked until the user scrolls themselves.
  const clicked = useRef(false);

  useEffect(() => {
    function release() {
      clicked.current = false;
    }
    function update() {
      if (clicked.current) return;
      const tops = groups.map(
        (g) =>
          document.getElementById(g.id)?.getBoundingClientRect().top ??
          Infinity,
      );
      const page = document.documentElement;
      const atEnd =
        page.scrollHeight > window.innerHeight &&
        window.scrollY + window.innerHeight >= page.scrollHeight - 2;
      const i = groupInView(tops, atEnd);
      if (i >= 0) setActive(groups[i].id);
    }
    for (const type of USER_SCROLL) {
      window.addEventListener(type, release, { passive: true });
    }
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const frame = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(frame);
      for (const type of USER_SCROLL) window.removeEventListener(type, release);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [groups]);

  return (
    <nav
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-3 border-b border-border-subtle pb-3 md:sticky md:top-16 md:border-r md:border-b-0 md:pr-4 md:pb-0"
    >
      <p
        id={headingId}
        className="px-3 text-sm font-semibold text-ink-secondary"
      >
        On this page
      </p>
      <ul
        ref={fadeRef}
        style={fadeStyle}
        className="-mx-1 flex gap-1 overflow-x-auto px-1 md:mx-0 md:flex-col md:overflow-visible md:px-0"
      >
        {groups.map((g) => {
          const on = g.id === active;
          return (
            <li key={g.id} className="shrink-0">
              <a
                href={`#${g.id}`}
                aria-current={on ? "location" : undefined}
                onClick={(event) => {
                  const target = document.getElementById(g.id);
                  if (!target) return;
                  event.preventDefault();
                  clicked.current = true;
                  setActive(g.id);
                  window.history.replaceState(null, "", `#${g.id}`);
                  target.scrollIntoView({
                    behavior: reduced ? "auto" : "smooth",
                    block: "start",
                  });
                  target.focus({ preventScroll: true });
                }}
                className={linkClass(on)}
              >
                {g.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
