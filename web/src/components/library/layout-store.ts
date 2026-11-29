"use client";

import { useSyncExternalStore } from "react";

import { LIBRARY_LAYOUTS, type LibraryLayout } from "@/lib/library";

// The library's chosen view (By channel, All, Gallery), remembered in localStorage.

export const LIBRARY_LAYOUT_KEY = "autoclipper.library-view";
export const DEFAULT_LAYOUT: LibraryLayout = "gallery";

/** The remembered view, or Gallery (also on the server and when storage is off). */
export function readLibraryLayout(): LibraryLayout {
  if (typeof window === "undefined") return DEFAULT_LAYOUT;
  try {
    const saved = window.localStorage.getItem(LIBRARY_LAYOUT_KEY);
    return LIBRARY_LAYOUTS.includes(saved as LibraryLayout)
      ? (saved as LibraryLayout)
      : DEFAULT_LAYOUT;
  } catch {
    return DEFAULT_LAYOUT;
  }
}

export function saveLibraryLayout(layout: LibraryLayout) {
  try {
    window.localStorage.setItem(LIBRARY_LAYOUT_KEY, layout);
  } catch {
    // Storage disabled: the choice lasts until the page is left.
  }
}

const noop = () => () => {};

/** False while hydrating server HTML, then true. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
}
