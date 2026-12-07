"use client";

// Settings' groups as a column beside them (a row above them on phones). A link jumps to its
// group, and the group in view is marked, so Help is one tap away however long the page is.

import { useEffect, useState } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

export interface SettingsGroup {
  /** The id of the group's element on the page. */
  id: string;
  label: string;
}

/** How far below the window's top a group counts as reached (past the sticky top bar). */
const REACHED_PX = 120;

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

export function SettingsNav({ groups }: { groups: readonly SettingsGroup[] }) {
  const reduced = usePrefersReducedMotion();
  const [active, setActive] = useState(groups[0]?.id ?? "");

  useEffect(() => {
    function update() {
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
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const frame = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [groups]);

  return (
    <nav
      aria-label="Settings groups"
      className="-mx-1 overflow-x-auto px-1 md:sticky md:top-16 md:mx-0 md:overflow-visible md:px-0"
    >
      <ul className="flex gap-1 md:flex-col">
        {groups.map((g) => {
          const on = g.id === active;
          return (
            <li key={g.id} className="shrink-0">
              <a
                href={`#${g.id}`}
                aria-current={on ? "true" : undefined}
                onClick={(event) => {
                  const target = document.getElementById(g.id);
                  if (!target) return;
                  event.preventDefault();
                  setActive(g.id);
                  window.history.replaceState(null, "", `#${g.id}`);
                  target.scrollIntoView({
                    behavior: reduced ? "auto" : "smooth",
                    block: "start",
                  });
                  target.focus({ preventScroll: true });
                }}
                className={`flex min-h-9 items-center rounded-full px-3.5 text-sm whitespace-nowrap transition-colors ${
                  on
                    ? "bg-surface-control font-medium text-ink-primary"
                    : "text-ink-secondary hover:bg-surface-control hover:text-ink-primary"
                } ${FOCUS_RING}`}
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
