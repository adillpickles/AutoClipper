import type { ComponentType, ReactNode } from "react";

import type { IconProps } from "@/components/ui/icons";

/** A step's heading (with its icon), one short line, then its content. */
export function StepFrame({
  titleId,
  icon: Icon,
  title,
  lead,
  children,
}: {
  titleId: string;
  icon: ComponentType<IconProps>;
  title: string;
  lead: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col items-start gap-3">
        <span className="grid size-11 place-items-center rounded-card bg-accent-soft text-accent-soft-ink">
          <Icon className="size-5" />
        </span>
        <div className="flex flex-col gap-1">
          <h2
            id={titleId}
            tabIndex={-1}
            className="text-title font-semibold text-pretty text-ink-primary focus:outline-none"
          >
            {title}
          </h2>
          <p className="text-sm text-pretty text-ink-secondary">{lead}</p>
        </div>
      </div>
      {children}
    </div>
  );
}

/** The step's buttons: the way back on the left, the way on at the right. */
export function StepActions({
  back,
  children,
}: {
  back?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-4">
      <div className="flex items-center gap-2">{back}</div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {children}
      </div>
    </div>
  );
}
