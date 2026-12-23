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
    <header className="editor-bar window-drag sticky top-0 z-30 flex h-(--editor-bar-height) shrink-0 items-center gap-1.5 bg-surface-canvas/90 pr-[calc(var(--window-right)+0.75rem)] pl-[calc(var(--window-left)+0.375rem)] backdrop-blur-md sm:gap-3 sm:pr-[calc(var(--window-right)+1.5rem)] sm:pl-[calc(var(--window-left)+1rem)]">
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
