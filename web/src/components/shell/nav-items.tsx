import type { ComponentType } from "react";

import {
  ChannelsIcon,
  HomeIcon,
  LibraryIcon,
  SettingsIcon,
  TimelineIcon,
  type IconProps,
} from "@/components/ui/icons";

export interface NavItem {
  href: "/" | "/channels" | "/library" | "/how-it-works" | "/settings";
  label: string;
  icon: ComponentType<IconProps>;
  match: (path: string) => boolean;
}

const under = (base: string) => (path: string) =>
  path === base || path.startsWith(`${base}/`);

/** The main navigation. Settings sits apart at the bottom of the sidebar. */
export const MAIN_NAV: readonly NavItem[] = [
  { href: "/", label: "Home", icon: HomeIcon, match: (path) => path === "/" },
  {
    href: "/channels",
    label: "Channels",
    icon: ChannelsIcon,
    match: under("/channels"),
  },
  {
    href: "/library",
    label: "Library",
    icon: LibraryIcon,
    // A job's results belong to the library.
    match: (path) => under("/library")(path) || under("/jobs")(path),
  },
];

export const HOW_IT_WORKS_NAV: NavItem = {
  href: "/how-it-works",
  label: "How it works",
  icon: TimelineIcon,
  match: under("/how-it-works"),
};

export const SETTINGS_NAV: NavItem = {
  href: "/settings",
  label: "Settings",
  icon: SettingsIcon,
  match: under("/settings"),
};

/** `/library/` and `/library` are the same page; only the root keeps its slash. */
export function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}
