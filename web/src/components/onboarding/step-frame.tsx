"use client";

import { useEffect, useRef, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { ChevronLeftIcon } from "@/components/ui/icons";

/** How a part of a step comes in: its words first, then what they're about. */
export function enter(order: 0 | 1 | 2) {
  return {
    className: "motion-safe:animate-screen-in",
    style: { animationDelay: `${80 + order * 120}ms` },
  };
}

/** On a very large window everything grows with it, not just the heading. */
const LARGE = "min-[2000px]:[zoom:1.25]";

/**
 * One screen: a big heading, at most one line under it, then its content and buttons. The
 * heading takes the focus, so a screen reader starts with it, unless the step focuses a field.
 */
export function StepFrame({
  titleId,
  title,
  lead,
  back,
  big = false,
  focusTitle = true,
  children,
}: {
  titleId: string;
  title: ReactNode;
  lead?: ReactNode;
  back?: (() => void) | null;
  /** Nothing but the heading, as large as the greeting. */
  big?: boolean;
  focusTitle?: boolean;
  children?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusTitle) heading.current?.focus({ preventScroll: true });
  }, [focusTitle]);
  const words = enter(0);
  const content = enter(1);
  return (
    <div className="flex w-full flex-col items-center gap-9 short:gap-5">
      {back && (
        <Button
          variant="ghost"
          size="sm"
          onClick={back}
          className="absolute top-[calc(var(--window-top)+1.25rem)] left-5"
        >
          <ChevronLeftIcon className="size-4" />
          Back
        </Button>
      )}
      <div
        className={`flex flex-col items-center gap-3 text-center ${LARGE} ${words.className}`}
        style={words.style}
      >
        <h2
          id={titleId}
          ref={heading}
          tabIndex={-1}
          className={`leading-[1.08] font-semibold tracking-[-0.035em] text-balance text-ink-primary outline-none ${
            big
              ? "text-[clamp(2.5rem,7.4vmin,5rem)]"
              : "text-[clamp(1.875rem,5.6vmin,3.5rem)]"
          }`}
        >
          {title}
        </h2>
        {lead && (
          <p className="max-w-[34rem] text-[clamp(0.9375rem,1.9vmin,1.125rem)] leading-normal text-balance text-ink-secondary">
            {lead}
          </p>
        )}
      </div>
      {children && (
        <div
          className={`flex w-full flex-col items-center gap-7 short:gap-4 ${LARGE} ${content.className}`}
          style={content.style}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** The step's one main button, with the quiet way past it under it. */
export function StepButtons({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 short:gap-1">
      {children}
    </div>
  );
}
