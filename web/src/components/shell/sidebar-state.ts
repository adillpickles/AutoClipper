"use client";

import { useSyncExternalStore } from "react";

// The sidebar's expanded/collapsed choice. It lives on <html data-sidebar> so CSS can size the
// sidebar before React hydrates (the inline script below sets it from localStorage), and in
// localStorage so it's remembered. Collapsed is the default.

export const SIDEBAR_STORAGE_KEY = "autoclipper.sidebar";
const CHANGE_EVENT = "autoclipper:sidebar";

/**
 * Runs in <head> before the first paint (see app/layout.tsx), so a remembered "expanded"
 * sidebar never flashes collapsed first.
 */
export const SIDEBAR_INIT_SCRIPT = `try{document.documentElement.dataset.sidebar=localStorage.getItem(${JSON.stringify(
  SIDEBAR_STORAGE_KEY,
)})==="expanded"?"expanded":"collapsed"}catch(e){}`;

function readExpanded(): boolean {
  return document.documentElement.dataset.sidebar === "expanded";
}

function subscribe(onChange: () => void): () => void {
  function onStorage(event: StorageEvent) {
    if (event.key !== SIDEBAR_STORAGE_KEY) return;
    document.documentElement.dataset.sidebar =
      event.newValue === "expanded" ? "expanded" : "collapsed";
    onChange();
  }
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function setSidebarExpanded(expanded: boolean) {
  const value = expanded ? "expanded" : "collapsed";
  document.documentElement.dataset.sidebar = value;
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, value);
  } catch {
    // Private mode or storage disabled: the choice lasts for this page only.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** Whether the desktop sidebar is expanded. False on the server and while hydrating. */
export function useSidebarExpanded(): boolean {
  return useSyncExternalStore(subscribe, readExpanded, () => false);
}
