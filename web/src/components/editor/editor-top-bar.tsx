import type { ReactNode } from "react";

import { ShellStatus } from "@/components/shell/shell-status";
import { IconLink } from "@/components/ui/icon-button";
import { ArrowLeftIcon } from "@/components/ui/icons";

/**
 * The clip editor's top bar: a back arrow, the clip's title at a heading's size, the status chips,
 * and its actions (Reset, Export) at a full button size with room around them. Taller than the
 * focus shell's 48px bar, so the title and the actions don't sit jammed in the corners; it keeps
 * the same look (sticky, translucent over the page).
 */
export function EditorTopBar({
  back,
  title,
  actions,
}: {
  back: { href: string; label: string };
  title: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-1.5 bg-surface-canvas/90 pr-3 pl-1.5 backdrop-blur-md sm:h-16 sm:gap-3 sm:pr-6 sm:pl-4">
      <IconLink
        href={back.href}
        label={back.label}
        size="lg"
        tooltipSide="bottom"
      >
        <ArrowLeftIcon className="size-5" />
      </IconLink>
      <div className="min-w-0 flex-1 text-ink-primary">{title}</div>
      <ShellStatus compact />
      {actions && (
        <div className="flex shrink-0 items-center gap-2 sm:gap-3 sm:pl-3">
          {actions}
        </div>
      )}
    </header>
  );
}
