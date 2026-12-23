"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Suspense,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { BrandMark, MenuIcon } from "@/components/ui/icons";

import { OnboardingLayer } from "@/components/onboarding/onboarding";

import { AutoProcessor } from "./auto-processor";
import { DesktopConfigGuard } from "./desktop-config-guard";
import { MOBILE_DRAWER_ID, MobileDrawer } from "./mobile-drawer";
import { ActiveJobsContext, useActiveJobs } from "./running-jobs";
import { ShellStatus } from "./shell-status";
import { Sidebar } from "./sidebar";
import { TopBarSlotContext } from "./top-bar-title";

/** Whether the window has scrolled down from the top. */
function useScrolled(): boolean {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 2);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);
  return scrolled;
}

/**
 * The bar above the page: menu button (mobile), breadcrumb slot, status. Clear at the top of
 * the page, so a page's backdrop runs up behind it to the window's edge, and filled once the
 * page scrolls under it. 48px on a phone; from 768px it's only as tall as what it shows: 48px
 * with breadcrumbs or a status, nothing at all without them, so no empty band sits above the
 * page. In AutoClipper's own window it's also the title bar: as tall as the window's buttons, with
 * room for them, and its empty parts move the window. Its height is `--app-topbar-h` on the shell,
 * which backdrops reach up by.
 */
function TopBar({
  drawerOpen,
  onOpenDrawer,
  slotRef,
  barRef,
}: {
  drawerOpen: boolean;
  onOpenDrawer: () => void;
  slotRef: (node: HTMLDivElement | null) => void;
  barRef: (node: HTMLElement | null) => void;
}) {
  const scrolled = useScrolled();
  return (
    <header
      ref={barRef}
      data-scrolled={scrolled ? "true" : "false"}
      className={`window-drag app-topbar sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 pr-[calc(var(--window-right)+0.75rem)] pl-3 transition-colors duration-200 sm:pr-[calc(var(--window-right)+1.25rem)] sm:pl-5 md:h-auto md:min-h-(--window-top) ${
        scrolled ? "bg-surface-canvas/90 backdrop-blur-md" : "bg-transparent"
      }`}
    >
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
      <div
        ref={slotRef}
        className="flex min-w-0 flex-1 items-center md:[&:not(:empty)]:h-(--topbar-height)"
      />
      <div className="flex items-center md:[&:has(button,[data-testid=mock-data-status])]:h-(--topbar-height)">
        <ShellStatus />
      </div>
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
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const [barHeight, setBarHeight] = useState<number | null>(null);
  const [column, setColumn] = useState<HTMLElement | null>(null);
  const [columnWidth, setColumnWidth] = useState<number | null>(null);

  // The top bar's height, for the backdrops that reach up behind it (`--app-topbar-h`).
  useEffect(() => {
    if (!bar) return;
    const measure = () => setBarHeight(bar.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [bar]);

  // The page column's width, so page backdrops (`--app-main-w`) reach its edges even where a page
  // caps its own width on a very wide screen.
  useEffect(() => {
    if (!column) return;
    const measure = () => setColumnWidth(column.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, [column]);

  return (
    <TopBarSlotContext.Provider value={slot}>
      <ActiveJobsContext.Provider value={jobs}>
        <Suspense fallback={null}>
          <RouteChangeListener onChange={refresh} />
        </Suspense>
        <AutoProcessor />
        <OnboardingLayer />
        <div
          className="flex min-h-dvh w-full"
          style={
            {
              ...(barHeight === null
                ? {}
                : { "--app-topbar-h": `${barHeight}px` }),
              ...(columnWidth === null
                ? {}
                : { "--app-main-w": `${columnWidth}px` }),
            } as CSSProperties
          }
        >
          <Sidebar />
          <div ref={setColumn} className="flex min-w-0 flex-1 flex-col">
            <TopBar
              drawerOpen={drawerOpen}
              onOpenDrawer={() => setDrawerOpen(true)}
              slotRef={setSlot}
              barRef={setBar}
            />
            <DesktopConfigGuard />
            <div className="flex flex-1 flex-col">{children}</div>
          </div>
        </div>
        {drawerOpen && <MobileDrawer onClose={() => setDrawerOpen(false)} />}
      </ActiveJobsContext.Provider>
    </TopBarSlotContext.Provider>
  );
}
