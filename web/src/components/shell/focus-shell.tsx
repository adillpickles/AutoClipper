import type { ReactNode } from "react";

import { IconLink } from "@/components/ui/icon-button";
import { ArrowLeftIcon } from "@/components/ui/icons";

import { AutoProcessor } from "./auto-processor";
import { DesktopConfigGuard } from "./desktop-config-guard";
import { ShellStatus } from "./shell-status";

/**
 * The shell for focus pages (the `(focus)` route group: the setup page and the clip editor):
 * no sidebar, the whole width for the work. The page draws its own `FocusTopBar` first. The
 * channels' auto-process checker runs here too, so it keeps going on every page.
 */
export function FocusShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh w-full flex-col">
      <AutoProcessor />
      <DesktopConfigGuard />
      {children}
    </div>
  );
}

/**
 * A focus page's 48px top bar: a back arrow, the title, and on the right the status chips and
 * the page's main action (`actions`, e.g. a white "Export" button).
 */
export function FocusTopBar({
  back,
  title,
  actions,
}: {
  back: { href: string; label: string };
  title: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="window-drag sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 bg-surface-canvas/90 pr-[calc(var(--window-right)+0.5rem)] pl-[calc(var(--window-left)+0.5rem)] backdrop-blur-md sm:pr-[calc(var(--window-right)+0.75rem)] sm:pl-[calc(var(--window-left)+0.75rem)]">
      <IconLink href={back.href} label={back.label} tooltipSide="bottom">
        <ArrowLeftIcon className="size-[1.125rem]" />
      </IconLink>
      <div className="min-w-0 flex-1 truncate text-sm font-medium text-ink-primary">
        {title}
      </div>
      <ShellStatus compact />
      {actions && (
        <div className="flex shrink-0 items-center gap-2">{actions}</div>
      )}
    </header>
  );
}
