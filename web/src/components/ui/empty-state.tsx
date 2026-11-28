import type { ReactNode } from "react";

import { FilmIcon } from "./icons";

/**
 * An empty screen or list: an icon and one line, no box. `description` is an optional second,
 * quieter line; actions sit underneath.
 */
export function EmptyState({
  title,
  description,
  heading: Heading = "h2",
  icon,
  action,
  secondaryAction,
  className = "",
}: {
  title: string;
  description?: string;
  heading?: "h1" | "h2" | "h3";
  icon?: ReactNode;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`flex flex-col items-center gap-3 px-5 py-12 text-center sm:py-16 ${className}`}
    >
      <span aria-hidden="true" className="text-ink-tertiary [&_svg]:size-7">
        {icon ?? <FilmIcon />}
      </span>
      <div className="flex max-w-md flex-col gap-1">
        <Heading className="text-label font-medium text-balance text-ink-primary">
          {title}
        </Heading>
        {description && (
          <p className="text-sm text-pretty text-ink-secondary">
            {description}
          </p>
        )}
      </div>
      {(action || secondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
          {action}
          {secondaryAction}
        </div>
      )}
    </section>
  );
}
