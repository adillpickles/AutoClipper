"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

import { StatusChip } from "@/components/ui/status";
import { Tooltip } from "@/components/ui/tooltip";
import { getApiClient, isMockMode } from "@/lib/api/client";

import { PreflightStatus } from "./preflight-status";

// The API mode never changes while the page is open.
const subscribeNever = () => () => {};

/**
 * Whether the app is showing sample data: browser mock mode, or a backend started with
 * `--jobs mock`.
 */
export function useMockData(): boolean {
  // Read after hydration, never while hydrating: the server render and the browser's first
  // render must match even if their view of the API mode differs (#217).
  const browserMock = useSyncExternalStore(
    subscribeNever,
    isMockMode,
    () => false,
  );
  const [serverMock, setServerMock] = useState(false);

  useEffect(() => {
    if (browserMock) return;
    let cancelled = false;
    getApiClient()
      .getHealth()
      .then((health) => {
        if (!cancelled) setServerMock(health.job_runner === "mock");
      })
      .catch(() => {
        // The active screen handles server reachability errors.
      });
    return () => {
      cancelled = true;
    };
  }, [browserMock]);

  return browserMock || serverMock;
}

/** The right side of the top bar: the mock-data chip and the setup status. */
export function ShellStatus() {
  const mock = useMockData();
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {mock && (
        <Tooltip
          content="No server: the app is running on built-in sample data."
          side="bottom"
          describe
        >
          <span
            tabIndex={0}
            className="rounded-pill outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          >
            <StatusChip status="neutral">Mock data</StatusChip>
          </span>
        </Tooltip>
      )}
      <PreflightStatus />
    </div>
  );
}
