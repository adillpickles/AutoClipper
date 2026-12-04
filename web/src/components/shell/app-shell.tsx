"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { BrandMark, MenuIcon } from "@/components/ui/icons";

import { AutoProcessor } from "./auto-processor";
import { MOBILE_DRAWER_ID, MobileDrawer } from "./mobile-drawer";
import { ActiveJobsContext, useActiveJobs } from "./running-jobs";
import { ShellStatus } from "./shell-status";
import { Sidebar } from "./sidebar";
import { TopBarSlotContext } from "./top-bar-title";

/** The 48px bar above the page: menu button (mobile), breadcrumb slot, status. */
function TopBar({
  drawerOpen,
  onOpenDrawer,
  slotRef,
}: {
  drawerOpen: boolean;
  onOpenDrawer: () => void;
  slotRef: (node: HTMLDivElement | null) => void;
}) {
  return (
    <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 bg-surface-canvas px-3 sm:px-5 md:bg-surface-canvas/90 md:backdrop-blur-md">
      <div className="flex items-center gap-1 md:hidden">
        <IconButton
          label="Open navigation"
          tooltip={false}
          aria-haspopup="dialog"
          aria-expanded={drawerOpen}
          aria-controls={drawerOpen ? MOBILE_DRAWER_ID : undefined}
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

/** Calls `onChange` after every client-side navigation (not on the first render). */
function RouteChangeListener({ onChange }: { onChange: () => void }) {
  const pathname = usePathname();
  const previous = useRef(pathname);
  useEffect(() => {
    if (previous.current === pathname) return;
    previous.current = pathname;
    onChange();
  }, [pathname, onChange]);
  return null;
}

/**
 * The app shell for regular pages (the `(app)` route group): the collapsible sidebar on the
 * left (a drawer below 768px), the top bar, and the page. Pages fill the top bar's left side
 * with `TopBarTitle`. Focus pages use `FocusShell` instead. The shell polls active jobs once
 * for the sidebar and the drawer, and again after every navigation, and runs the channels'
 * auto-process checker (`AutoProcessor`).
 */
export function AppShell({ children }: { children: ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const { jobs, refresh } = useActiveJobs();

  return (
    <TopBarSlotContext.Provider value={slot}>
      <ActiveJobsContext.Provider value={jobs}>
        <Suspense fallback={null}>
          <RouteChangeListener onChange={refresh} />
        </Suspense>
        <AutoProcessor />
        <div className="flex min-h-dvh w-full">
          <Sidebar />
          <div className="flex min-w-0 flex-1 flex-col">
            <TopBar
              drawerOpen={drawerOpen}
              onOpenDrawer={() => setDrawerOpen(true)}
              slotRef={setSlot}
            />
            <div className="flex flex-1 flex-col">{children}</div>
          </div>
        </div>
        {drawerOpen && <MobileDrawer onClose={() => setDrawerOpen(false)} />}
      </ActiveJobsContext.Provider>
    </TopBarSlotContext.Provider>
  );
}
