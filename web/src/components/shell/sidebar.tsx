"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";

import { buttonClasses, FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  BrandMark,
  PlusIcon,
  SidebarCollapseIcon,
  SidebarExpandIcon,
} from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";

import {
  MAIN_NAV,
  normalizePath,
  SETTINGS_NAV,
  type NavItem,
} from "./nav-items";
import { RunningJobsIndicator, useRunningJobCount } from "./running-jobs";
import { setSidebarExpanded, useSidebarExpanded } from "./sidebar-state";

/**
 * Where the sidebar is drawn. `rail` is the desktop sidebar: a 56px icon rail with tooltips,
 * or 200px with labels when expanded (CSS follows `<html data-sidebar>`, so it's right from
 * the first paint). `drawer` is the mobile drawer, always with labels.
 */
type SidebarMode = "rail" | "drawer";

/** Visible in the drawer and the expanded sidebar; screen-reader-only in the rail. */
function labelClass(mode: SidebarMode) {
  return mode === "drawer"
    ? "truncate"
    : "sr-only sidebar-expanded:not-sr-only sidebar-expanded:truncate";
}

function NavLink({
  item,
  active,
  mode,
  expanded,
  onNavigate,
}: {
  item: NavItem;
  active: boolean;
  mode: SidebarMode;
  expanded: boolean;
  onNavigate?: () => void;
}) {
  const Icon = item.icon;
  const link = (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      onClick={onNavigate}
      className={`flex h-9 items-center gap-2.5 rounded-control text-sm font-medium transition-colors duration-150 ${
        mode === "drawer"
          ? "w-full px-2.5"
          : "w-10 justify-center sidebar-expanded:w-full sidebar-expanded:justify-start sidebar-expanded:px-2.5"
      } ${
        active
          ? "bg-accent-soft text-ink-primary"
          : "text-ink-secondary hover:bg-surface-control hover:text-ink-primary"
      } ${FOCUS_RING}`}
    >
      <Icon
        className={`size-[1.125rem] ${active ? "text-accent" : "text-current"}`}
      />
      <span className={labelClass(mode)}>{item.label}</span>
    </Link>
  );
  return mode === "rail" ? (
    <Tooltip content={item.label} side="right" disabled={expanded}>
      {link}
    </Tooltip>
  ) : (
    link
  );
}

function NavList({
  items,
  pathname,
  mode,
  expanded,
  onNavigate,
}: {
  items: readonly NavItem[];
  pathname: string;
  mode: SidebarMode;
  expanded: boolean;
  onNavigate?: () => void;
}) {
  return (
    <ul className="flex flex-col gap-0.5">
      {items.map((item) => (
        <li key={item.href}>
          <NavLink
            item={item}
            active={pathname !== "" && item.match(pathname)}
            mode={mode}
            expanded={expanded}
            onNavigate={onNavigate}
          />
        </li>
      ))}
    </ul>
  );
}

function ActiveNavList(props: Omit<Parameters<typeof NavList>[0], "pathname">) {
  const pathname = normalizePath(usePathname() ?? "/");
  return <NavList {...props} pathname={pathname} />;
}

/**
 * Nav items with the current page marked. `usePathname` suspends while a page with an unknown
 * dynamic segment prerenders (cacheComponents), so the fallback renders them unmarked.
 */
function Nav(props: Omit<Parameters<typeof NavList>[0], "pathname">) {
  return (
    <Suspense fallback={<NavList {...props} pathname="" />}>
      <ActiveNavList {...props} />
    </Suspense>
  );
}

/** The sidebar's contents: logo, the New button, navigation, running jobs and Settings. */
export function SidebarContent({
  mode,
  onNavigate,
}: {
  mode: SidebarMode;
  onNavigate?: () => void;
}) {
  const expandedState = useSidebarExpanded();
  // The drawer always shows labels; the rail follows the remembered choice.
  const expanded = mode === "drawer" || expandedState;
  const runningCount = useRunningJobCount();
  const rail = mode === "rail";

  return (
    <div
      className={`flex h-full flex-col gap-3 pb-3 ${
        rail ? "items-center px-2 sidebar-expanded:items-stretch" : "px-3"
      }`}
    >
      {/* Top row: the logo, and the collapse control on the desktop sidebar. */}
      <div
        className={`flex h-12 shrink-0 items-center ${
          rail
            ? "justify-center sidebar-expanded:justify-between sidebar-expanded:pl-1.5"
            : "pl-1"
        }`}
      >
        <Link
          href="/"
          aria-label="AutoClipper home"
          onClick={onNavigate}
          className={`items-center gap-2 rounded-control text-[0.9375rem] font-semibold tracking-[-0.01em] text-ink-primary ${FOCUS_RING} ${
            rail ? "hidden sidebar-expanded:inline-flex" : "inline-flex"
          }`}
        >
          <BrandMark className="size-6" />
          <span>AutoClipper</span>
        </Link>
        {rail && (
          <>
            <span className="sidebar-expanded:hidden">
              <Tooltip content="Expand sidebar" side="right">
                <button
                  type="button"
                  aria-label="Expand sidebar"
                  aria-controls="app-sidebar"
                  aria-expanded={false}
                  onClick={() => setSidebarExpanded(true)}
                  className={`group/expand relative inline-flex size-9 items-center justify-center rounded-control text-ink-secondary hover:bg-surface-control hover:text-ink-primary ${FOCUS_RING}`}
                >
                  <BrandMark className="size-6 group-hover/expand:opacity-0 group-focus-visible/expand:opacity-0" />
                  <SidebarExpandIcon className="absolute size-[1.125rem] opacity-0 group-hover/expand:opacity-100 group-focus-visible/expand:opacity-100" />
                </button>
              </Tooltip>
            </span>
            <span className="hidden sidebar-expanded:inline-flex">
              <IconButton
                label="Collapse sidebar"
                aria-controls="app-sidebar"
                aria-expanded={true}
                tooltip={false}
                size="md"
                onClick={() => setSidebarExpanded(false)}
              >
                <SidebarCollapseIcon />
              </IconButton>
            </span>
          </>
        )}
      </div>

      {/* The main action: start a new analysis. */}
      {rail ? (
        <>
          <span className="sidebar-expanded:hidden">
            <Tooltip content="New analysis" side="right" disabled={expanded}>
              <Link
                href="/"
                aria-label="New analysis"
                onClick={onNavigate}
                className={buttonClasses({
                  variant: "primary",
                  size: "md",
                  className: "w-9 px-0",
                })}
              >
                <PlusIcon className="size-[1.125rem]" strokeWidth={2.25} />
              </Link>
            </Tooltip>
          </span>
          <span className="hidden sidebar-expanded:flex sidebar-expanded:flex-col">
            <Link
              href="/"
              aria-label="New analysis"
              onClick={onNavigate}
              className={buttonClasses({
                variant: "primary",
                size: "md",
                className: "justify-start px-3",
              })}
            >
              <PlusIcon className="size-4" strokeWidth={2.25} />
              New
            </Link>
          </span>
        </>
      ) : (
        <Link
          href="/"
          aria-label="New analysis"
          onClick={onNavigate}
          className={buttonClasses({
            variant: "primary",
            size: "md",
            className: "justify-start px-3",
          })}
        >
          <PlusIcon className="size-4" strokeWidth={2.25} />
          New
        </Link>
      )}

      <Nav
        items={MAIN_NAV}
        mode={mode}
        expanded={expanded}
        onNavigate={onNavigate}
      />

      <div className="mt-auto flex flex-col gap-2">
        <div
          className={
            rail ? "flex justify-center sidebar-expanded:justify-start" : ""
          }
        >
          <RunningJobsIndicator
            count={runningCount}
            mode={rail ? "auto" : "full"}
            onNavigate={onNavigate}
          />
        </div>
        <Nav
          items={[SETTINGS_NAV]}
          mode={mode}
          expanded={expanded}
          onNavigate={onNavigate}
        />
      </div>
    </div>
  );
}

/** The desktop sidebar (768px and up). */
export function Sidebar() {
  return (
    <nav
      id="app-sidebar"
      aria-label="Primary"
      className="app-sidebar sticky top-0 hidden h-dvh shrink-0 overflow-x-hidden overflow-y-auto border-r border-border-subtle bg-surface-sidebar md:block"
    >
      <SidebarContent mode="rail" />
    </nav>
  );
}
