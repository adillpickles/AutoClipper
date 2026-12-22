"use client";

import { useEffect, useState } from "react";

import type { PreflightSetup } from "@/components/shell/use-preflight-setup";
import { Button } from "@/components/ui/button";
import type { ToolSetupItem } from "@/lib/api/types";

/** How long "The tools are ready." stays. */
const READY_MS = 2500;

const FINISHED = new Set(["done", "skipped", "verifying", "extracting"]);

/** How much of the tool download is over, in percent. */
export function downloadPercent(items: readonly ToolSetupItem[]): number {
  if (items.length === 0) return 0;
  const parts = items.map((item) =>
    FINISHED.has(item.stage) ? 1 : (item.fraction ?? 0),
  );
  return Math.floor(
    (parts.reduce((sum, part) => sum + part, 0) / items.length) * 100,
  );
}

/**
 * The tool download at the bottom of the window, whatever step is up: a thin bar and one line,
 * like the setup page's before it. When it fails it says why and offers to try again, and
 * nobody has to wait for it.
 */
export function DownloadLine({ preflight }: { preflight: PreflightSetup }) {
  const { running, setup, setupError, completedInstall } = preflight;
  const [readyShown, setReadyShown] = useState(false);
  const ready = completedInstall && !running && !setupError;
  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(() => setReadyShown(true), READY_MS);
    return () => window.clearTimeout(timer);
  }, [ready]);

  const failed = setupError !== null && !running;
  const shown = running || failed || (ready && !readyShown);
  const percent = ready ? 100 : downloadPercent(setup?.items ?? []);
  return (
    <div
      className={`flex flex-col items-center px-6 pb-[clamp(1.25rem,5vh,3.25rem)] transition-opacity duration-500 ${
        // The card takes its own room, so it never lies on a step's buttons.
        failed
          ? "relative shrink-0 pt-2"
          : "pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-surface-canvas from-60% to-transparent pt-10"
      } ${shown ? "" : "opacity-0"}`}
      data-testid="onboarding-download"
      hidden={!shown && !ready}
    >
      {failed ? (
        <div className="flex max-w-md flex-col items-center gap-2 rounded-card bg-surface-control px-4 py-3 text-center">
          <p role="alert" className="text-sm text-pretty text-ink-primary">
            {setupError}
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="bg-surface-elevated"
            onClick={() => void preflight.startDownload()}
          >
            Try again
          </Button>
        </div>
      ) : (
        <div className="flex w-full max-w-96 flex-col items-center gap-3">
          <div
            role="progressbar"
            aria-label="Tool download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-[3px] w-full overflow-hidden rounded-pill bg-white/9"
          >
            <div
              className="h-full w-full rounded-pill bg-accent transition-transform duration-[900ms] ease-out"
              style={{ transform: `translateX(${percent - 100}%)` }}
            />
          </div>
          <p className="text-sm text-ink-secondary tabular-nums">
            {ready
              ? "The tools are ready."
              : `Downloading the tools: ${percent}%`}
          </p>
        </div>
      )}
      <p role="status" className="sr-only">
        {ready
          ? "The tools are ready."
          : running
            ? "Downloading the tools."
            : ""}
      </p>
    </div>
  );
}
