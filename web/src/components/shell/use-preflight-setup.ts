"use client";

import { useEffect, useRef, useState } from "react";

import { getApiClient, isMockMode } from "@/lib/api/client";
import {
  requestErrorMessage,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/errors";
import type {
  PreflightCheck,
  PreflightReport,
  ToolSetupName,
  ToolSetupStatus,
} from "@/lib/api/types";

// The setup checks (`GET /api/v1/preflight`) and the one-click tool download
// (`/api/v1/tools/setup`), shared by the top bar's setup status and the older start-page banner.

/** Fired on `window` when the setup may have changed elsewhere (the welcome screen, #355). */
export const PREFLIGHT_CHANGED_EVENT = "autoclipper:preflight-changed";

const SETUP_POLL_BASE_MS = 1000;
const SETUP_POLL_MAX_BACKOFF_MS = 8000;
const SETUP_POLL_MAX_FAILURES = 4;

/** The checks that aren't ok, failures first. */
export function problemChecks(
  report: PreflightReport | null,
): PreflightCheck[] {
  if (!report) return [];
  const problems = report.checks.filter((check) => check.status !== "ok");
  return problems.sort((a, b) => {
    if (a.status === b.status) return 0;
    return a.status === "fail" ? -1 : 1;
  });
}

/** Missing tools the server can download itself (not a broken path someone configured). */
export function installableMissingTools(
  problems: PreflightCheck[],
): ToolSetupName[] {
  const missing: ToolSetupName[] = [];
  for (const check of problems) {
    if (check.source === "config") continue;
    if (
      check.name === "ffmpeg" ||
      check.name === "twitch_downloader" ||
      check.name === "deno"
    ) {
      missing.push(check.name);
    }
  }
  return missing;
}

export function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const TOOL_NAMES: Record<ToolSetupName, string> = {
  ffmpeg: "FFmpeg & FFprobe",
  twitch_downloader: "TwitchDownloaderCLI",
  deno: "Deno",
};

export function downloadButtonLabel(
  missing: ToolSetupName[],
  running: boolean,
  hasError: boolean,
  pollLost: boolean,
): string {
  if (running) return "Downloading tools...";
  if (pollLost) return "Check setup status";
  if (hasError) return "Try again";
  if (missing.length === 1) {
    return `Download ${TOOL_NAMES[missing[0]]}`;
  }
  return "Download missing tools";
}

export function stageBadgeText(stage: string): string {
  switch (stage) {
    case "queued":
      return "Queued";
    case "checking":
      return "Checking";
    case "downloading":
      return "Downloading";
    case "verifying":
      return "Verifying SHA-256";
    case "extracting":
      return "Extracting";
    case "done":
      return "Installed";
    case "skipped":
      return "Already installed";
    case "failed":
      return "Failed";
    default:
      return stage;
  }
}

function stageAnnouncement(setup: ToolSetupStatus | null): string {
  if (!setup || setup.items.length === 0) return "";
  return setup.items
    .map((item) => `${item.label}: ${stageBadgeText(item.stage)}`)
    .join(". ");
}

export interface PreflightSetup {
  /** True in browser mock mode, where there's no server to check. */
  browserMock: boolean;
  /** The latest checks, or null until they load. */
  report: PreflightReport | null;
  /** The checks couldn't be loaded (the server is down, or too old). */
  loadFailed: boolean;
  problems: PreflightCheck[];
  missingTools: ToolSetupName[];
  setup: ToolSetupStatus | null;
  running: boolean;
  setupError: string | null;
  pollLost: boolean;
  completedInstall: boolean;
  hasFailure: boolean;
  /** The tools were just installed and nothing else is wrong. */
  showCompleted: boolean;
  /** There's something to show: a problem, a download running, or a fresh install. */
  visible: boolean;
  showInstallPanel: boolean;
  /** Stage-only text for a polite live region (byte counts stay quiet). */
  announcement: string;
  startDownload: () => Promise<void>;
  /** Show checks fetched elsewhere (`PUT /settings/twitch` answers with fresh ones). */
  applyReport: (report: PreflightReport) => void;
}

/**
 * Loads the setup checks once, and runs and follows the one-click download of the managed
 * tools (polling with backoff, then refreshing the checks when it ends).
 */
export function usePreflightSetup(): PreflightSetup {
  const browserMock = isMockMode();
  const [report, setReport] = useState<PreflightReport | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [setup, setSetup] = useState<ToolSetupStatus | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [pollLost, setPollLost] = useState(false);
  const [pollAttempt, setPollAttempt] = useState(0);
  const [starting, setStarting] = useState(false);
  const [completedInstall, setCompletedInstall] = useState(false);

  const mountedRef = useRef(true);
  const userStartedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (browserMock) return;
    let cancelled = false;
    const api = getApiClient();
    api
      .getPreflight()
      .then((result) => {
        if (!cancelled) setReport(result);
      })
      .catch(() => {
        // Reachability or older-backend errors: the top bar stays quiet (form submission
        // reports them); the first-run screen says the checks didn't load.
        if (!cancelled) setLoadFailed(true);
      });
    const initialSetup = api.getToolSetup?.();
    if (initialSetup) {
      initialSetup
        .then((result) => {
          if (
            !cancelled &&
            !userStartedRef.current &&
            result &&
            result.state !== "idle"
          ) {
            setSetup(result);
          }
        })
        .catch(() => {
          // Older backend without /tools/setup: the checks still work.
        });
    }
    // Check again when the welcome screen (or anything else) changed the setup.
    const refresh = () => {
      api
        .getPreflight()
        .then((result) => {
          if (!cancelled) {
            setReport(result);
            setLoadFailed(false);
          }
        })
        .catch(() => {});
      // A download started there goes on: follow it here too.
      api
        .getToolSetup?.()
        ?.then((result) => {
          if (!cancelled && result && result.state !== "idle") setSetup(result);
        })
        .catch(() => {});
    };
    window.addEventListener(PREFLIGHT_CHANGED_EVENT, refresh);
    return () => {
      cancelled = true;
      window.removeEventListener(PREFLIGHT_CHANGED_EVENT, refresh);
    };
  }, [browserMock]);

  const setupState = setup?.state ?? null;

  useEffect(() => {
    if (browserMock || setupState !== "running" || pollLost) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let delayMs = SETUP_POLL_BASE_MS;
    const api = getApiClient();

    function scheduleNext(waitMs: number) {
      if (cancelled) return;
      timer = setTimeout(() => {
        void poll();
      }, waitMs);
    }

    async function poll() {
      const pending = api.getToolSetup?.();
      if (!pending) return;
      try {
        const next = await pending;
        if (cancelled || !next) return;
        failures = 0;
        delayMs = SETUP_POLL_BASE_MS;
        setSetup(next);
        if (next.state === "done" || next.state === "failed") {
          if (next.state === "done") {
            setCompletedInstall(true);
          }
          // Gate this refresh on component mount (not this effect's `cancelled`),
          // because `setSetup(next)` immediately cleans up this polling effect.
          api
            .getPreflight()
            .then((fresh) => {
              if (mountedRef.current) setReport(fresh);
            })
            .catch(() => {
              // Ignore refresh failure; user still sees the setup outcome.
            });
          return;
        }
        scheduleNext(SETUP_POLL_BASE_MS);
      } catch {
        if (cancelled) return;
        failures += 1;
        if (failures >= SETUP_POLL_MAX_FAILURES) {
          setPollLost(true);
          setRequestError(
            `Lost the connection while checking the tool setup. ${SERVER_UNREACHABLE_MESSAGE}`,
          );
          return;
        }
        const wait = delayMs;
        delayMs = Math.min(delayMs * 2, SETUP_POLL_MAX_BACKOFF_MS);
        scheduleNext(wait);
      }
    }

    scheduleNext(SETUP_POLL_BASE_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [browserMock, setupState, pollLost, pollAttempt]);

  const problems = problemChecks(report);
  const missingTools = installableMissingTools(problems);
  const running = starting || (setup?.state === "running" && !pollLost);
  const setupError =
    requestError ??
    (setup?.state === "failed"
      ? (setup.error?.message ??
        "Tool download failed. Try again or install manually.")
      : null);
  const hasFailure = problems.some((check) => check.status === "fail");
  const showCompleted = completedInstall && problems.length === 0 && !running;
  const visible =
    !browserMock && (problems.length > 0 || running || showCompleted);
  const showInstallPanel =
    missingTools.length > 0 || running || setupError !== null || pollLost;

  async function startDownload() {
    if (running) return;
    const api = getApiClient();
    setRequestError(null);

    if (pollLost) {
      setStarting(true);
      try {
        const current = await api.getToolSetup();
        if (!mountedRef.current) return;
        setPollLost(false);
        setSetup(current);
        if (current.state === "running") {
          setPollAttempt((n) => n + 1);
          return;
        }
        if (current.state === "done") {
          setCompletedInstall(true);
        }
        const fresh = await api.getPreflight().catch(() => null);
        if (mountedRef.current && fresh) setReport(fresh);
      } catch (error) {
        if (mountedRef.current) {
          setRequestError(requestErrorMessage(error));
        }
      } finally {
        if (mountedRef.current) setStarting(false);
      }
      return;
    }

    userStartedRef.current = true;
    setPollLost(false);
    setStarting(true);
    try {
      const targetTools = missingTools.length > 0 ? missingTools : undefined;
      const { setup: next } = await api.startToolSetup(
        targetTools ? { tools: targetTools } : undefined,
      );
      if (!mountedRef.current) return;
      setSetup(next);
      if (next.state === "done") {
        setCompletedInstall(true);
        const fresh = await api.getPreflight().catch(() => null);
        if (mountedRef.current && fresh) setReport(fresh);
      }
    } catch (error) {
      if (mountedRef.current) {
        setRequestError(requestErrorMessage(error));
      }
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  }

  function applyReport(next: PreflightReport) {
    setReport(next);
    setLoadFailed(false);
  }

  return {
    browserMock,
    report,
    loadFailed,
    problems,
    missingTools,
    setup,
    running,
    setupError,
    pollLost,
    completedInstall,
    hasFailure,
    showCompleted,
    visible,
    showInstallPanel,
    announcement: stageAnnouncement(setup),
    startDownload,
    applyReport,
  };
}
