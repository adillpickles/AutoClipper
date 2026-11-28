"use client";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type {
  PreflightCheck,
  ToolSetupItem,
  ToolSetupName,
  ToolSetupStatus,
} from "@/lib/api/types";

import {
  downloadButtonLabel,
  formatMegabytes,
  stageBadgeText,
} from "./use-preflight-setup";

/** The one-click download of the managed tools, with per-tool progress and errors. */
export function ToolInstallPanel({
  missingTools,
  setup,
  running,
  setupError,
  pollLost,
  announcement,
  onActionClick,
}: {
  missingTools: ToolSetupName[];
  setup: ToolSetupStatus | null;
  running: boolean;
  setupError: string | null;
  pollLost: boolean;
  announcement: string;
  onActionClick: () => void;
}) {
  const items = setup?.items ?? [];
  return (
    <div className="mt-3 rounded-card bg-surface-control p-3 text-ink-primary">
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-col gap-0.5">
          <p className="font-medium text-ink-primary">
            Automatic local tool setup
          </p>
          <p className="text-xs text-ink-secondary">
            Downloads pinned upstream builds (FFmpeg/FFprobe GPL-3.0,
            TwitchDownloaderCLI MIT) into your AutoClipper tools folder with
            SHA-256 verification.
          </p>
        </div>
        <Button
          variant="primary"
          size="sm"
          onClick={onActionClick}
          disabled={running}
          className="self-start"
        >
          {downloadButtonLabel(
            missingTools,
            running,
            setupError !== null,
            pollLost,
          )}
        </Button>
      </div>

      {/* Stage-only polite announcement so byte-count ticks stay quiet. */}
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      {items.length > 0 && (
        <div className="mt-3 flex flex-col gap-2 border-t border-border-subtle pt-2.5">
          {items.map((item) => (
            <ToolProgressRow key={item.tool} item={item} />
          ))}
        </div>
      )}

      {setupError && (
        <p
          role="alert"
          className="mt-3 rounded-control bg-status-failed-soft px-3 py-2 text-xs text-ink-primary"
        >
          {setupError}
        </p>
      )}
    </div>
  );
}

/** The checks that need attention, failures first, each with its fix. */
export function PreflightChecklist({
  problems,
  completedInstall,
  running,
  setupError,
}: {
  problems: PreflightCheck[];
  completedInstall: boolean;
  running: boolean;
  setupError: string | null;
}) {
  return (
    <>
      {completedInstall && !running && !setupError && problems.length > 0 && (
        <p className="mt-3 rounded-control bg-status-done-soft px-3 py-2 text-xs text-ink-primary">
          Managed tools installed. Complete the remaining items below to finish
          setup.
        </p>
      )}

      <ul className="mt-3 flex flex-col divide-y divide-border-subtle">
        {problems.map((check) => {
          const isFail = check.status === "fail";
          return (
            <li key={check.name} className="py-2.5 text-ink-primary">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={isFail ? "danger" : "signal"}>
                  {isFail ? "Required" : "Warning"}
                </Badge>
                <span className="font-medium">{check.label}</span>
              </div>
              <p className="mt-1 text-ink-secondary">{check.message}</p>
              {check.fix && (
                <p className="mt-1.5 rounded-control bg-surface-canvas px-2.5 py-1.5 font-mono text-xs break-words text-ink-secondary">
                  Fix: {check.fix}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function ToolProgressRow({ item }: { item: ToolSetupItem }) {
  const pct = item.fraction !== null ? Math.round(item.fraction * 100) : null;
  const byteText =
    item.bytes_downloaded !== null && item.bytes_total !== null
      ? `${formatMegabytes(item.bytes_downloaded)} / ${formatMegabytes(item.bytes_total)}`
      : null;
  const active =
    item.stage === "downloading" ||
    item.stage === "verifying" ||
    item.stage === "extracting" ||
    item.stage === "checking";

  return (
    <div className="flex flex-col gap-1 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-ink-primary">{item.label}</span>
        <span className="text-ink-secondary tabular-nums">
          {stageBadgeText(item.stage)}
          {pct !== null ? ` (${pct}%)` : ""}
          {byteText ? ` · ${byteText}` : ""}
        </span>
      </div>
      <p className="text-ink-secondary">{item.message}</p>
      {(active || item.stage === "done") && (
        <div
          role="progressbar"
          aria-label={`${item.label} setup progress`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct ?? undefined}
          className="h-1 w-full overflow-hidden rounded-pill bg-surface-elevated"
        >
          <div
            className={
              item.stage === "done"
                ? "h-full rounded-pill bg-status-done transition-all"
                : pct !== null
                  ? "h-full rounded-pill bg-status-running transition-all"
                  : "h-full w-1/3 rounded-pill bg-status-running motion-safe:animate-pulse"
            }
            style={
              item.stage === "done"
                ? { width: "100%" }
                : pct !== null
                  ? { width: `${pct}%` }
                  : undefined
            }
          />
        </div>
      )}
    </div>
  );
}
