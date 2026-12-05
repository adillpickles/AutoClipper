"use client";

import { useSyncExternalStore } from "react";

import {
  DESKTOP_CONFIG_MISSING_MESSAGE,
  isDesktopConfigMissing,
} from "@/lib/api/client";

const subscribeNever = () => () => {};

function readDesktopConfigMissing(): boolean {
  return typeof isDesktopConfigMissing === "function"
    ? isDesktopConfigMissing()
    : false;
}

/**
 * Surfaces a clear startup error when a packaged desktop build didn't receive its runtime
 * API configuration from `/runtime-config.js`, instead of silently running in mock mode (#70).
 */
export function DesktopConfigGuard() {
  const missing = useSyncExternalStore(
    subscribeNever,
    readDesktopConfigMissing,
    () => false,
  );
  if (!missing) return null;
  return (
    <div
      role="alert"
      data-testid="desktop-config-error"
      className="flex flex-wrap items-center justify-between gap-3 border-b border-status-failed/30 bg-status-failed/10 px-4 py-2.5 text-sm text-status-failed"
    >
      <p className="font-medium">{DESKTOP_CONFIG_MISSING_MESSAGE}</p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="rounded-control border border-status-failed/40 px-3 py-1 text-xs font-medium text-ink-primary transition-colors hover:bg-surface-elevated"
      >
        Reload
      </button>
    </div>
  );
}
