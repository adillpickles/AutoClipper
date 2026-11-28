"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { BrandMark, MenuIcon } from "@/components/ui/icons";

import { MobileDrawer } from "./mobile-drawer";
import { ShellStatus } from "./shell-status";
import { Sidebar } from "./sidebar";
import { TopBarSlotContext } from "./top-bar-title";

/** The 48px bar above the page: menu button (mobile), breadcrumb slot, status. */
function TopBar({
  onOpenDrawer,
  slotRef,
}: {
  onOpenDrawer: () => void;
  slotRef: (node: HTMLDivElement | null) => void;
}) {
  return (
    <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 bg-surface-canvas/90 px-3 backdrop-blur-md sm:px-5">
      <div className="flex items-center gap-1 md:hidden">
        <IconButton
          label="Open navigation"
          tooltip={false}
          aria-haspopup="dialog"
          onClick={onOpenDrawer}
          className="-ml-1"
        >
          <MenuIcon className="size-[1.125rem]" />
        </IconButton>
        <Link
          href="/"
          aria-label="AutoClipper home"
          className={`inline-flex rounded-control ${FOCUS_RING}`}
        >
          <BrandMark className="size-6" />
        </Link>
      </div>
      <div ref={slotRef} className="flex min-w-0 flex-1 items-center" />
      <ShellStatus />
    </header>
  );
}

/**
 * The app shell for regular pages (the `(app)` route group): the collapsible sidebar on the
 * left (a drawer below 768px), the top bar, and the page. Pages fill the top bar's left side
 * with `TopBarTitle`. Focus pages use `FocusShell` instead.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);

  return (
    <TopBarSlotContext.Provider value={slot}>
      <div className="flex min-h-dvh w-full">
        <Sidebar />
        <div className="flex min-w-0 flex-1 flex-col">
          <TopBar onOpenDrawer={() => setDrawerOpen(true)} slotRef={setSlot} />
          <div className="flex flex-1 flex-col">{children}</div>
        </div>
      </div>
      {drawerOpen && <MobileDrawer onClose={() => setDrawerOpen(false)} />}
    </TopBarSlotContext.Provider>
  );
}
