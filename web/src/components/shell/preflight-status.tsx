"use client";

import { iconButtonClasses } from "@/components/ui/icon-button";
import {
  AlertCircleIcon,
  CheckCircleIcon,
  WarningIcon,
} from "@/components/ui/icons";
import { Popover } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/progress";
import { Tooltip } from "@/components/ui/tooltip";

import { PreflightChecklist, ToolInstallPanel } from "./preflight-details";
import { usePreflightSetup } from "./use-preflight-setup";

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
    ? "Pinned FFmpeg/FFprobe and TwitchDownloaderCLI builds were verified and installed. AutoClipper is ready."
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
      {/* Announce the state once: an alert for required items, politely otherwise. */}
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
            <ToolInstallPanel
              missingTools={preflight.missingTools}
              setup={preflight.setup}
              running={running}
              setupError={preflight.setupError}
              pollLost={preflight.pollLost}
              announcement={preflight.announcement}
              onActionClick={() => void preflight.startDownload()}
            />
          )}
          {problems.length > 0 && (
            <div className="max-h-[min(24rem,60dvh)] overflow-y-auto">
              <PreflightChecklist
                problems={problems}
                completedInstall={preflight.completedInstall}
                running={running}
                setupError={preflight.setupError}
              />
            </div>
          )}
        </Popover>
      )}
    </>
  );
}
