"use client";

// Settings → Help: things read or done once, kept out of the everyday navigation. Each row does
// what it names: "How it works" opens the page; in sample mode (#347), "Restart the tour" starts
// the tour over; in the app (#355), "Show the welcome screen again" reopens the first-run steps.
// Only rows that work here show.

import Link from "next/link";
import { useId, type ComponentType, type ReactNode } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import {
  ChevronRightIcon,
  SparkIcon,
  TimelineIcon,
  ToolIcon,
  type IconProps,
} from "@/components/ui/icons";
import { openOnboarding } from "@/lib/onboarding";
import { startSampleTour } from "@/lib/sample-mode";

const ROW_CLASS = `flex min-h-14 w-full items-center gap-3 rounded-card bg-surface-control px-4 py-3 text-left transition-colors hover:bg-surface-elevated ${FOCUS_RING}`;

function RowBody({
  icon: Icon,
  label,
  hint,
}: {
  icon: ComponentType<IconProps>;
  label: string;
  hint: string;
}): ReactNode {
  return (
    <>
      <Icon className="size-5 shrink-0 text-ink-secondary" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-medium text-ink-primary">{label}</span>
        <span className="text-2xs text-ink-secondary">{hint}</span>
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-ink-tertiary" />
    </>
  );
}

/**
 * The Help group: "How it works", then in sample mode (#347) "Restart the tour", and against a
 * real server (#355) "Show the welcome screen again".
 */
export function HelpSection({
  sample = false,
  welcome = false,
}: {
  sample?: boolean;
  welcome?: boolean;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-title font-semibold text-ink-primary">
        Help
      </h2>
      <ul className="flex max-w-3xl flex-col gap-2">
        <li>
          <Link href="/how-it-works" className={ROW_CLASS}>
            <RowBody
              icon={TimelineIcon}
              label="How it works"
              hint="How AutoClipper scores and ranks a stream's moments"
            />
          </Link>
        </li>
        {welcome && (
          <li>
            <button
              type="button"
              onClick={openOnboarding}
              className={ROW_CLASS}
            >
              <RowBody
                icon={ToolIcon}
                label="Show the welcome screen again"
                hint="Add a streamer, the tools and your Twitch keys, step by step."
              />
            </button>
          </li>
        )}
        {sample && (
          <li>
            <button
              type="button"
              onClick={startSampleTour}
              className={ROW_CLASS}
            >
              <RowBody
                icon={SparkIcon}
                label="Restart the tour"
                hint="Walk through one clip again, from the start."
              />
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}
