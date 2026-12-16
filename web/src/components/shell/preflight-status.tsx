"use client";

import { Button } from "@/components/ui/button";
import { iconButtonClasses } from "@/components/ui/icon-button";
import {
  AlertCircleIcon,
  CheckCircleIcon,
  WarningIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { Popover } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/progress";
import { StatusDot } from "@/components/ui/status";
import { Tooltip } from "@/components/ui/tooltip";
import type { PreflightCheck, ToolSetupItem } from "@/lib/api/types";

import {
  downloadButtonLabel,
  formatMegabytes,
  stageBadgeText,
  usePreflightSetup,
  type PreflightSetup,
} from "./use-preflight-setup";

/**
 * The setup status in the top bar: a small icon when `GET /api/v1/preflight` reports a problem
 * (red when something required is missing, orange for optional items), a spinner while the
 * tools download and a green check right after they install. It opens a popover with the
 * checks and the one-click tool download. Nothing shows when everything is fine, or in
 * browser mock mode.
 */
export function PreflightStatus() {
  const preflight = usePreflightSetup();
  const { browserMock, problems, hasFailure, running, showCompleted, visible } =
    preflight;

  if (browserMock) return null;

  const title = showCompleted
    ? "Managed tools installed"
    : hasFailure
      ? "Setup issues need attention"
      : "Optional setup items missing";
  const summary = showCompleted
    ? "Pinned FFmpeg/FFprobe, TwitchDownloaderCLI and Deno builds were verified and installed. AutoClipper is ready."
    : hasFailure
      ? "Some required local tools or credentials are missing before real VOD analysis can run."
      : "AutoClipper can run, but some optional features are currently unavailable.";
  const label = running ? "Setup: downloading tools" : `Setup: ${title}`;

  const icon = running ? (
    <Spinner className="size-4" />
  ) : showCompleted ? (
    <CheckCircleIcon className="size-[1.125rem] text-status-done" />
  ) : hasFailure ? (
    <AlertCircleIcon className="size-[1.125rem] text-status-failed" />
  ) : (
    <WarningIcon className="size-[1.125rem] text-status-warning" />
  );

  return (
    <>
      {/* Announce the state once: an alert for required items, politely otherwise. The polite
          region exists before the checks load, so a warning is announced as a change. */}
      {hasFailure ? (
        <p role="alert" className="sr-only">
          {visible ? title : ""}
        </p>
      ) : (
        <p role="status" aria-live="polite" className="sr-only">
          {visible ? title : ""}
        </p>
      )}
      {visible && (
        <Popover
          label="Setup status"
          side="bottom"
          align="end"
          className="w-[min(24rem,calc(100vw-1rem))] text-sm"
          trigger={(props) => (
            <Tooltip content={title} side="bottom">
              <button
                type="button"
                aria-label={label}
                {...props}
                className={iconButtonClasses({ variant: "ghost" })}
              >
                {icon}
              </button>
            </Tooltip>
          )}
        >
          <div className="flex flex-col gap-1">
            <h2 className="text-label font-semibold text-ink-primary">
              {title}
            </h2>
            <p className="text-ink-secondary">{summary}</p>
          </div>
          {preflight.showInstallPanel && !showCompleted && (
            <ToolDownload preflight={preflight} />
          )}
          {problems.length > 0 && (
            <ChecksList preflight={preflight} problems={problems} />
          )}
        </Popover>
      )}
    </>
  );
}

/** The one-click download of the managed tools: a row with the button, then progress. */
function ToolDownload({ preflight }: { preflight: PreflightSetup }) {
  const { setup, running, setupError, pollLost, missingTools } = preflight;
  const items = setup?.items ?? [];
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-border-subtle pt-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1">
          <span className="font-medium text-ink-primary">
            Automatic tool setup
          </span>
          <InfoTip label="About the automatic tool setup" side="bottom">
            Downloads pinned upstream builds (FFmpeg/FFprobe GPL-3.0,
            TwitchDownloaderCLI MIT, Deno MIT for YouTube links) into your
            AutoClipper tools folder with SHA-256 verification.
          </InfoTip>
        </div>
        <Button
          variant="primary"
          size="sm"
          onClick={() => void preflight.startDownload()}
          disabled={running}
          className="shrink-0"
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
        {preflight.announcement}
      </p>

      {items.map((item) => (
        <ToolProgressRow key={item.tool} item={item} />
      ))}

      {setupError && (
        <p role="alert" className="text-sm text-status-failed">
          {setupError}
        </p>
      )}
    </div>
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
    <div className="flex flex-col gap-1 text-sm">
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
          className="h-1 w-full overflow-hidden rounded-pill bg-surface-control"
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

/** The checks that need attention, failures first: one row each, the fix as plain text. */
function ChecksList({
  preflight,
  problems,
}: {
  preflight: PreflightSetup;
  problems: PreflightCheck[];
}) {
  const { completedInstall, running, setupError } = preflight;
  return (
    <div className="mt-3 max-h-[min(24rem,60dvh)] overflow-y-auto border-t border-border-subtle">
      {completedInstall && !running && !setupError && (
        <p className="pt-3 text-sm text-status-done">
          Managed tools installed. Complete the remaining items below to finish
          setup.
        </p>
      )}
      <ul className="flex flex-col divide-y divide-border-subtle">
        {problems.map((check) => {
          const isFail = check.status === "fail";
          return (
            <li key={check.name} className="flex flex-col gap-0.5 py-2.5">
              <div className="flex items-center gap-2">
                <StatusDot status={isFail ? "failed" : "warning"} />
                <span className="min-w-0 flex-1 font-medium text-ink-primary">
                  {check.label}
                </span>
                <span
                  className={`text-2xs font-medium ${
                    isFail ? "text-status-failed" : "text-status-warning"
                  }`}
                >
                  {isFail ? "Required" : "Optional"}
                </span>
              </div>
              <p className="pl-3.5 [overflow-wrap:anywhere] text-ink-secondary">
                {check.message}
              </p>
              {check.fix && (
                <p className="pl-3.5 text-sm [overflow-wrap:anywhere] text-ink-secondary">
                  Fix: {check.fix}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
