"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";

import { buttonClasses, FOCUS_RING } from "@/components/ui/button";
import {
  BrandMark,
  PlusIcon,
  SidebarCollapseIcon,
  SidebarExpandIcon,
} from "@/components/ui/icons";
import { Tooltip } from "@/components/ui/tooltip";
import { requestLinkFocus } from "@/lib/link-focus";

import {
  HOW_IT_WORKS_NAV,
  MAIN_NAV,
  normalizePath,
  SETTINGS_NAV,
  type NavItem,
} from "./nav-items";
import { RunningJobsIndicator } from "./running-jobs";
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
      className={`flex h-8 items-center gap-2.5 rounded-control text-sm font-medium transition-colors duration-150 ${
        mode === "drawer"
          ? "w-full px-2.5"
          : "w-9 justify-center sidebar-expanded:w-full sidebar-expanded:justify-start sidebar-expanded:px-2.5"
      } ${
        active
          ? "bg-accent-soft text-ink-primary"
          : "text-ink-secondary hover:bg-surface-control hover:text-ink-primary"
      } ${FOCUS_RING}`}
    >
      <Icon className={`size-4 ${active ? "text-accent" : "text-current"}`} />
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
    <ul className="flex flex-col">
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

/**
 * The one button that collapses and expands the desktop sidebar. It stays the same element in
 * both states (only its name and icon change), so keyboard focus stays on it. On the rail it
 * shows the logo, which turns into the expand icon on hover and focus.
 */
function SidebarToggle({ expanded }: { expanded: boolean }) {
  const label = expanded ? "Collapse sidebar" : "Expand sidebar";
  return (
    <Tooltip content={label} side="right">
      <button
        type="button"
        aria-label={label}
        aria-controls="app-sidebar"
        aria-expanded={expanded}
        onClick={() => setSidebarExpanded(!expanded)}
        className={`group/toggle relative inline-flex size-8 shrink-0 items-center justify-center rounded-control text-ink-secondary transition-colors hover:bg-surface-control hover:text-ink-primary ${FOCUS_RING}`}
      >
        <BrandMark className="size-6 group-hover/toggle:opacity-0 group-focus-visible/toggle:opacity-0 sidebar-expanded:hidden" />
        <SidebarExpandIcon className="absolute size-4 opacity-0 group-hover/toggle:opacity-100 group-focus-visible/toggle:opacity-100 sidebar-expanded:hidden" />
        <SidebarCollapseIcon className="hidden size-4 sidebar-expanded:block" />
      </button>
    </Tooltip>
  );
}

const NEW_PILL = buttonClasses({
  variant: "primary",
  size: "sm",
  className: "w-full justify-start px-3",
});

/** The sidebar's contents: logo, the New button, navigation, running jobs and Settings. */
export function SidebarContent({
  mode,
  onNavigate,
}: {
  mode: SidebarMode;
  onNavigate?: () => void;
}) {
  const expandedState = useSidebarExpanded();
  // "New" opens the start page with its link box focused (Home and the logo just open it).
  const startNew = () => {
    requestLinkFocus();
    onNavigate?.();
  };
  // The drawer always shows labels; the rail follows the remembered choice.
  const expanded = mode === "drawer" || expandedState;
  const rail = mode === "rail";

  return (
    <div
      className={`flex h-full flex-col gap-3 pb-3 ${
        rail ? "items-center px-2.5 sidebar-expanded:items-stretch" : "px-3"
      }`}
    >
      {/* Top row: the logo, and the collapse control on the desktop sidebar. */}
      <div
        className={`flex h-12 shrink-0 items-center ${
          rail
            ? "justify-center sidebar-expanded:justify-between sidebar-expanded:pl-1"
            : "pl-1"
        }`}
      >
        <Link
          href="/"
          aria-label="AutoClipper home"
          onClick={onNavigate}
          className={`items-center gap-2 rounded-control text-sm font-semibold tracking-[-0.01em] text-ink-primary ${FOCUS_RING} ${
            rail ? "hidden sidebar-expanded:inline-flex" : "inline-flex"
          }`}
        >
          <BrandMark className="size-6" />
          <span>AutoClipper</span>
        </Link>
        {rail && <SidebarToggle expanded={expandedState} />}
      </div>

      {/* The main action: start a new analysis. */}
      {rail ? (
        <>
          <span className="sidebar-expanded:hidden">
            <Tooltip content="New analysis" side="right" disabled={expanded}>
              <Link
                href="/"
                aria-label="New analysis"
                onClick={startNew}
                className={buttonClasses({
                  variant: "primary",
                  size: "sm",
                  className: "w-8 px-0",
                })}
              >
                <PlusIcon className="size-4" strokeWidth={2.25} />
              </Link>
            </Tooltip>
          </span>
          <span className="hidden sidebar-expanded:flex sidebar-expanded:flex-col">
            <Link
              href="/"
              aria-label="New analysis"
              onClick={startNew}
              className={NEW_PILL}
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
          onClick={startNew}
          className={NEW_PILL}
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
            mode={rail ? "auto" : "full"}
            onNavigate={onNavigate}
          />
        </div>
        <Nav
          items={[HOW_IT_WORKS_NAV, SETTINGS_NAV]}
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
      className="app-sidebar sticky top-0 hidden h-dvh shrink-0 overflow-x-hidden overflow-y-auto bg-surface-sidebar md:block"
    >
      <SidebarContent mode="rail" />
    </nav>
  );
}
