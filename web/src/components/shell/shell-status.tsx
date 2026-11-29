"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status";
import { Tooltip } from "@/components/ui/tooltip";
import { getApiClient, isMockMode } from "@/lib/api/client";

import { PreflightStatus } from "./preflight-status";

// The API mode never changes while the page is open.
const subscribeNever = () => () => {};

/**
 * Where sample data comes from, if anywhere: `browser` (browser mock mode, no server) or
 * `server` (a backend started with `--jobs mock`). Null for real analyses.
 */
export function useMockData(): "browser" | "server" | null {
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

  if (browserMock) return "browser";
  return serverMock ? "server" : null;
}

const MOCK_EXPLANATION = {
  browser: "No server: the app is running on built-in sample data.",
  server:
    "The server runs sample jobs (started with --jobs mock), not real analyses.",
} as const;

/** The right side of the top bar: the mock-data chip and the setup status. */
export function ShellStatus() {
  const mock = useMockData();
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {mock && (
        <Tooltip content={MOCK_EXPLANATION[mock]} side="bottom" describe>
          <span tabIndex={0} className={`rounded-pill ${FOCUS_RING}`}>
            <StatusChip status="neutral">Mock data</StatusChip>
          </span>
        </Tooltip>
      )}
      <PreflightStatus />
    </div>
  );
}
