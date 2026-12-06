"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

import { StatusChip, StatusDot } from "@/components/ui/status";
import { Tooltip } from "@/components/ui/tooltip";
import { getApiClient, isMockMode } from "@/lib/api/client";
import { isSampleMode } from "@/lib/api/mode";

import { TakeTourButton } from "@/components/sample/sample-mode";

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
  // Sample mode's (#347) analyses are real, so no "Mock data" chip.
  const sample = isSampleMode();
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

  if (sample) return null;
  if (browserMock) return "browser";
  return serverMock ? "server" : null;
}

const MOCK_EXPLANATION = {
  browser: "No server: the app is running on built-in sample data.",
  server:
    "The server runs sample jobs (started with --jobs mock), not real analyses.",
} as const;

/**
 * The mock-data status: a quiet chip, not a control (no tab stop). Hovering shows what it means;
 * screen readers read it with the chip. `compact` (a focus page's top bar) shrinks it to a dot
 * on phones, so the page title keeps its room.
 */
function MockDataStatus({
  mock,
  compact,
}: {
  mock: "browser" | "server";
  compact: boolean;
}) {
  const explanation = MOCK_EXPLANATION[mock];
  return (
    <Tooltip content={explanation} side="bottom">
      <span data-testid="mock-data-status" className="inline-flex">
        <span
          data-testid="mock-data-chip"
          className={compact ? "hidden sm:inline-flex" : "inline-flex"}
        >
          <StatusChip status="neutral">
            <span aria-hidden="true">Mock data</span>
          </StatusChip>
        </span>
        {compact && (
          <span
            aria-hidden="true"
            className="inline-flex size-5 items-center justify-center rounded-pill bg-status-neutral-soft sm:hidden"
          >
            <StatusDot status="neutral" />
          </span>
        )}
        <span className="sr-only">Mock data. {explanation}</span>
      </span>
    </Tooltip>
  );
}

/**
 * The right side of the top bar: the mock-data status and the setup status, and in sample mode
 * (#347) "Take the tour".
 */
export function ShellStatus({ compact = false }: { compact?: boolean }) {
  const mock = useMockData();
  const sample = isSampleMode();
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {sample && <TakeTourButton compact={compact} />}
      {mock && <MockDataStatus mock={mock} compact={compact} />}
      <PreflightStatus />
    </div>
  );
}
