"use client";

// Settings → Help: things read once, kept out of the everyday navigation. Each row opens
// what it names.

import Link from "next/link";
import { useId, type ComponentType } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import {
  ChevronRightIcon,
  TimelineIcon,
  type IconProps,
} from "@/components/ui/icons";

interface HelpRow {
  href: string;
  label: string;
  hint: string;
  icon: ComponentType<IconProps>;
}

const ROWS: readonly HelpRow[] = [
  {
    href: "/how-it-works",
    label: "How it works",
    hint: "How AutoClipper scores and ranks a stream's moments",
    icon: TimelineIcon,
  },
];

export function HelpSection() {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-title font-semibold text-ink-primary">
        Help
      </h2>
      <ul className="flex max-w-3xl flex-col gap-2">
        {ROWS.map(({ href, label, hint, icon: Icon }) => (
          <li key={href}>
            <Link
              href={href}
              className={`flex min-h-14 items-center gap-3 rounded-card bg-surface-control px-4 py-3 transition-colors hover:bg-surface-elevated ${FOCUS_RING}`}
            >
              <Icon className="size-5 shrink-0 text-ink-secondary" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-medium text-ink-primary">
                  {label}
                </span>
                <span className="text-2xs text-ink-secondary">{hint}</span>
              </span>
              <ChevronRightIcon className="size-4 shrink-0 text-ink-tertiary" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
