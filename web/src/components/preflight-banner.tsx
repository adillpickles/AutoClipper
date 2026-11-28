"use client";

import { useEffect, useState, type KeyboardEvent } from "react";

import {
  PreflightChecklist as BannerChecklist,
  ToolInstallPanel as InstallPanel,
} from "@/components/shell/preflight-details";
import { usePreflightSetup } from "@/components/shell/use-preflight-setup";
import { FOCUS_RING } from "@/components/ui/button";

// The full-width setup banner the start page used to show. The top bar's setup status
// (components/shell/preflight-status.tsx) replaces it and shares its logic and parts; this
// component is no longer rendered and goes away with the start page redesign (#263).

const BANNER_BASE =
  "relative overflow-hidden rounded-card border bg-surface-panel p-4 text-sm sm:p-5";
const DISMISS_CLASS = `-mt-1 -mr-1 inline-flex min-h-8 shrink-0 items-center rounded-pill px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-control hover:text-ink-primary ${FOCUS_RING}`;

export function PreflightBanner() {
  const {
    browserMock,
    problems,
    missingTools,
    setup,
    running,
    setupError,
    pollLost,
    completedInstall,
    hasFailure,
    showCompleted: showCompletedBanner,
    showInstallPanel,
    announcement,
    startDownload,
  } = usePreflightSetup();
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!dismissed) return;
    // The dismiss control unmounts with the banner, so put focus on the form
    // the user is about to fill in.
    document.querySelector<HTMLInputElement>('input[name="vod"]')?.focus();
  }, [dismissed]);

  if (browserMock || dismissed) return null;

  const visible = problems.length > 0 || running || showCompletedBanner;
  const handleActionClick = () => void startDownload();

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      setDismissed(true);
    }
  }

  if (showCompletedBanner) {
    return (
      <section
        role="status"
        aria-live="polite"
        aria-atomic="true"
        onKeyDown={handleKeyDown}
        className={`${BANNER_BASE} border-success-border`}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold text-ink-primary">
              Managed tools installed
            </h2>
            <p className="text-ink-secondary">
              Pinned FFmpeg/FFprobe and TwitchDownloaderCLI builds were verified
              and installed. AutoClipper is ready.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            aria-label="Dismiss setup notice"
            className={DISMISS_CLASS}
          >
            Dismiss
          </button>
        </div>
      </section>
    );
  }

  // The polite region is mounted before the request resolves so a warning-only
  // result is announced as a change to an existing live region.
  if (!hasFailure) {
    return (
      <div
        onKeyDown={handleKeyDown}
        className={visible ? `${BANNER_BASE} border-signal-border` : undefined}
      >
        <section
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={visible ? undefined : "sr-only"}
        >
          {visible && (
            <BannerHeader
              tone="warn"
              title="Optional setup items missing"
              summary="AutoClipper can run, but some optional features are currently unavailable."
              onDismiss={() => setDismissed(true)}
            />
          )}
        </section>
        {visible && showInstallPanel && (
          <InstallPanel
            missingTools={missingTools}
            setup={setup}
            running={running}
            setupError={setupError}
            pollLost={pollLost}
            announcement={announcement}
            onActionClick={handleActionClick}
          />
        )}
        {visible && (
          <BannerChecklist
            problems={problems}
            completedInstall={completedInstall}
            running={running}
            setupError={setupError}
          />
        )}
      </div>
    );
  }

  // Keep the assertive alert limited to static readiness status so live download
  // byte-count updates in InstallPanel never interrupt screen readers.
  return (
    <div
      onKeyDown={handleKeyDown}
      className={`${BANNER_BASE} border-danger-border`}
    >
      <section role="alert" aria-atomic="true">
        <BannerHeader
          tone="fail"
          title="Setup issues need attention"
          summary="Some required local tools or credentials are missing before real VOD analysis can run."
          onDismiss={() => setDismissed(true)}
        />
      </section>
      {showInstallPanel && (
        <InstallPanel
          missingTools={missingTools}
          setup={setup}
          running={running}
          setupError={setupError}
          pollLost={pollLost}
          announcement={announcement}
          onActionClick={handleActionClick}
        />
      )}
      <BannerChecklist
        problems={problems}
        completedInstall={completedInstall}
        running={running}
        setupError={setupError}
      />
    </div>
  );
}

function BannerHeader({
  tone,
  title,
  summary,
  onDismiss,
}: {
  tone: "warn" | "fail";
  title: string;
  summary: string;
  onDismiss: () => void;
}) {
  const fail = tone === "fail";
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex flex-col gap-1">
        <h2
          className={`text-base font-semibold ${
            fail ? "text-status-failed" : "text-status-warning"
          }`}
        >
          {title}
        </h2>
        <p className="text-ink-secondary">{summary}</p>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss setup notice"
        className={DISMISS_CLASS}
      >
        Dismiss
      </button>
    </div>
  );
}
