"use client";

import { useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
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
    <div data-testid="desktop-config-error" className="px-4 pt-3">
      <Notice
        tone="danger"
        role="alert"
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => window.location.reload()}
          >
            Reload
          </Button>
        }
      >
        {DESKTOP_CONFIG_MISSING_MESSAGE}
      </Notice>
    </div>
  );
}
