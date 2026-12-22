"use client";

// The welcome screen's own steps (#355): what AutoClipper does, the tools, Twitch, and where to
// start. Optional steps from `./extra-steps` go between Twitch and the last one.

import { useRouter } from "next/navigation";
import { useState, type ComponentType } from "react";

import {
  TwitchKeysForm,
  TwitchKeysGuide,
} from "@/components/settings/twitch-keys-form";
import { stageBadgeText } from "@/components/shell/use-preflight-setup";
import { Button } from "@/components/ui/button";
import {
  CaptionsIcon,
  ChannelsIcon,
  CheckCircleIcon,
  FilmIcon,
  LibraryIcon,
  LinkIcon,
  ListIcon,
  ScissorsIcon,
  SparkIcon,
  ToolIcon,
  type IconProps,
} from "@/components/ui/icons";
import { Notice } from "@/components/ui/notice";
import { ProgressBar } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusDot } from "@/components/ui/status";
import type { PreflightCheck, ToolSetupItem } from "@/lib/api/types";
import { requestLinkFocus } from "@/lib/link-focus";

import { StepActions, StepFrame } from "./step-frame";
import type { OnboardingStep, OnboardingStepContext } from "./steps";

/** Rows of a step that appear one after another (all at once under reduced motion). */
function paced(index: number) {
  return {
    className: "motion-safe:animate-rise-in",
    style: { animationDelay: `${120 + index * 180}ms` },
  };
}

// --- 1. Welcome ---------------------------------------------------------------------------

const HOW_IT_WORKS: readonly {
  icon: ComponentType<IconProps>;
  text: string;
}[] = [
  { icon: LinkIcon, text: "Paste a stream link" },
  { icon: SparkIcon, text: "We find the best moments" },
  { icon: FilmIcon, text: "You get ready-to-post clips" },
];

function WelcomeStep({ next, close, titleId }: OnboardingStepContext) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h2
          id={titleId}
          tabIndex={-1}
          className="text-display font-semibold text-pretty text-ink-primary focus:outline-none"
        >
          Welcome to AutoClipper
        </h2>
        <p className="text-sm text-ink-secondary">
          Turn a long stream into short clips, in three steps.
        </p>
      </div>
      <ol className="grid grid-cols-3 gap-2" data-testid="onboarding-how">
        {HOW_IT_WORKS.map(({ icon: Icon, text }, index) => {
          const pace = paced(index);
          return (
            <li
              key={text}
              className={`flex flex-col items-center gap-2 rounded-card bg-surface-control px-2 py-4 text-center ${pace.className}`}
              style={pace.style}
            >
              <span className="grid size-11 place-items-center rounded-pill bg-accent-soft text-accent-soft-ink">
                <Icon className="size-5" />
              </span>
              <span className="text-sm font-medium text-pretty text-ink-primary">
                {text}
              </span>
            </li>
          );
        })}
      </ol>
      <StepActions
        back={
          <Button variant="ghost" size="sm" onClick={close}>
            Skip setup
          </Button>
        }
      >
        <Button onClick={next}>Get started</Button>
      </StepActions>
    </div>
  );
}

// --- 2. Tools -----------------------------------------------------------------------------

const TOOL_ROWS: readonly {
  name: string;
  label: string;
  hint: string;
  icon: ComponentType<IconProps>;
}[] = [
  {
    name: "ffmpeg",
    label: "Video tools",
    hint: "Cut and caption clips",
    icon: ScissorsIcon,
  },
  {
    name: "twitch_downloader",
    label: "Chat downloader",
    hint: "Read a stream's chat",
    icon: ListIcon,
  },
  {
    name: "deno",
    label: "YouTube links",
    hint: "Read YouTube videos",
    icon: LinkIcon,
  },
  {
    name: "captions",
    label: "Captions",
    hint: "Words on your clips",
    icon: CaptionsIcon,
  },
];

const WORKING_STAGES = new Set([
  "queued",
  "checking",
  "downloading",
  "verifying",
  "extracting",
]);

function ToolRow({
  label,
  hint,
  icon: Icon,
  check,
  item,
}: {
  label: string;
  hint: string;
  icon: ComponentType<IconProps>;
  check: PreflightCheck | undefined;
  item: ToolSetupItem | undefined;
}) {
  const working = item !== undefined && WORKING_STAGES.has(item.stage);
  const ok = check?.status === "ok" || item?.stage === "done";
  const failed = item?.stage === "failed";
  const pct =
    item?.fraction !== null && item?.fraction !== undefined
      ? Math.round(item.fraction * 100)
      : null;
  return (
    <li
      className="flex flex-col gap-2 rounded-card bg-surface-control px-3 py-2.5"
      data-tool={check?.name}
    >
      <div className="flex items-center gap-3">
        <Icon className="size-5 shrink-0 text-ink-secondary" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-medium text-ink-primary">{label}</span>
          <span className="text-2xs text-ink-secondary">{hint}</span>
        </span>
        {ok ? (
          <span className="flex items-center gap-1 text-2xs font-medium text-status-done">
            <CheckCircleIcon className="size-4" />
            Ready
          </span>
        ) : working ? (
          <span className="text-2xs text-ink-secondary tabular-nums">
            {stageBadgeText(item.stage)}
            {pct !== null ? ` ${pct}%` : ""}
          </span>
        ) : (
          <span
            className={`flex items-center gap-1.5 text-2xs font-medium ${
              failed ? "text-status-failed" : "text-status-warning"
            }`}
          >
            <StatusDot status={failed ? "failed" : "warning"} />
            {failed
              ? "Failed"
              : check?.name === "captions"
                ? "Not installed"
                : "Needed"}
          </span>
        )}
      </div>
      {working && (
        <ProgressBar value={pct} label={`${label} download`} size="sm" />
      )}
      {!ok &&
        !working &&
        check?.fix &&
        (check.name === "captions" || check.source === "config") && (
          <p className="text-2xs text-pretty text-ink-secondary">{check.fix}</p>
        )}
    </li>
  );
}

function ToolsStep({ next, back, preflight, titleId }: OnboardingStepContext) {
  const { report, loadFailed, missingTools, running, setupError, setup } =
    preflight;
  const checks = report?.checks ?? [];
  // Captions come with the app and Deno is only for YouTube; show them when missing or running.
  const rows = TOOL_ROWS.filter((row) => {
    if (row.name === "captions") {
      return checks.some((c) => c.name === "captions" && c.status !== "ok");
    }
    if (row.name === "deno") {
      return (
        checks.some((c) => c.name === "deno" && c.status !== "ok") ||
        (setup?.items.some((i) => i.tool === "deno") ?? false)
      );
    }
    return true;
  });
  const needsDownload = missingTools.length > 0;
  const toolsReady =
    report !== null &&
    !needsDownload &&
    !running &&
    checks
      .filter((c) => c.name === "ffmpeg" || c.name === "twitch_downloader")
      .every((c) => c.status === "ok");

  return (
    <StepFrame
      titleId={titleId}
      icon={ToolIcon}
      title={toolsReady ? "Your tools are ready" : "Get the free tools"}
      lead="AutoClipper uses a few free tools to cut clips and read chat. One click downloads them."
    >
      {loadFailed && report === null ? (
        <Notice tone="danger">
          Couldn&apos;t check the tools. Check that AutoClipper is running, then
          try again from Settings.
        </Notice>
      ) : report === null ? (
        <div aria-busy="true" className="flex flex-col gap-2">
          <span className="sr-only">Checking the tools…</span>
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="onboarding-tools">
          {rows.map((row) => (
            <ToolRow
              key={row.name}
              label={row.label}
              hint={row.hint}
              icon={row.icon}
              check={checks.find((c) => c.name === row.name)}
              item={setup?.items.find((i) => i.tool === row.name)}
            />
          ))}
        </ul>
      )}
      <p className="sr-only" role="status" aria-live="polite">
        {preflight.announcement}
      </p>
      {setupError && (
        <p role="alert" className="text-sm text-status-failed">
          {setupError}
        </p>
      )}
      <StepActions
        back={
          <Button variant="ghost" size="sm" onClick={back}>
            Back
          </Button>
        }
      >
        {needsDownload || running ? (
          <>
            <Button variant="ghost" onClick={next}>
              Later
            </Button>
            <Button
              onClick={() => void preflight.startDownload()}
              disabled={running}
            >
              {running
                ? "Downloading…"
                : setupError
                  ? "Try again"
                  : "Download tools"}
            </Button>
          </>
        ) : (
          <Button onClick={next}>Next</Button>
        )}
      </StepActions>
    </StepFrame>
  );
}

// --- 3. Twitch ----------------------------------------------------------------------------

function TwitchStep({ next, back, preflight, titleId }: OnboardingStepContext) {
  const connected =
    preflight.report?.checks.some(
      (c) => c.name === "twitch_credentials" && c.status === "ok",
    ) ?? false;
  const [editing, setEditing] = useState(false);
  const showForm = !connected || editing;

  return (
    <StepFrame
      titleId={titleId}
      icon={ChannelsIcon}
      title={showForm ? "Connect Twitch" : "Twitch is connected"}
      lead={
        showForm
          ? "To read a Twitch stream, AutoClipper uses your own free Twitch app keys. You can also add them later in Settings."
          : "AutoClipper can read Twitch streams and their chat."
      }
    >
      {showForm ? (
        <>
          <TwitchKeysGuide />
          <TwitchKeysForm
            onSaved={(report) => {
              preflight.applyReport(report);
              setEditing(false);
            }}
          />
        </>
      ) : (
        <div
          className="flex flex-wrap items-center gap-3 rounded-card bg-status-done-soft px-4 py-3"
          data-testid="twitch-connected"
        >
          <CheckCircleIcon className="size-5 shrink-0 text-status-done" />
          <span className="flex-1 text-sm font-medium text-ink-primary">
            Your Twitch keys work.
          </span>
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
            Use different keys
          </Button>
        </div>
      )}
      <StepActions
        back={
          <Button variant="ghost" size="sm" onClick={back}>
            Back
          </Button>
        }
      >
        {connected ? (
          <Button onClick={next}>Next</Button>
        ) : (
          <Button variant="secondary" onClick={next}>
            Skip for now
          </Button>
        )}
      </StepActions>
    </StepFrame>
  );
}

// --- Last. First clips --------------------------------------------------------------------

const WHERE_THINGS_ARE: readonly {
  icon: ComponentType<IconProps>;
  title: string;
  text: string;
}[] = [
  {
    icon: LinkIcon,
    title: "Paste a link",
    text: "Put a stream's link in the box on Home.",
  },
  {
    icon: ChannelsIcon,
    title: "Or follow a channel",
    text: "Channels lists a streamer's latest streams, ready to analyze.",
  },
  {
    icon: LibraryIcon,
    title: "Get your clips",
    text: "Finished clips wait in the Library, ranked and ready to post.",
  },
];

function FirstClipsStep({ back, close, titleId }: OnboardingStepContext) {
  const router = useRouter();
  return (
    <StepFrame
      titleId={titleId}
      icon={FilmIcon}
      title="Make your first clips"
      lead="Here's where everything is."
    >
      <ol className="flex flex-col gap-2" data-testid="onboarding-where">
        {WHERE_THINGS_ARE.map(({ icon: Icon, title, text }, index) => {
          const pace = paced(index);
          return (
            <li
              key={title}
              className={`flex items-center gap-3 rounded-card bg-surface-control px-3 py-2.5 ${pace.className}`}
              style={pace.style}
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-pill bg-accent-soft text-accent-soft-ink">
                <Icon className="size-4" />
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="text-sm font-medium text-ink-primary">
                  {title}
                </span>
                <span className="text-2xs text-pretty text-ink-secondary">
                  {text}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
      <StepActions
        back={
          <Button variant="ghost" size="sm" onClick={back}>
            Back
          </Button>
        }
      >
        <Button
          onClick={() => {
            close();
            router.push("/");
            // After the dialog has closed and handed focus back, or it would take it again.
            window.setTimeout(requestLinkFocus, 0);
          }}
        >
          Paste a link
        </Button>
      </StepActions>
    </StepFrame>
  );
}

export const WELCOME_STEP: OnboardingStep = {
  id: "welcome",
  label: "Welcome",
  Component: WelcomeStep,
};
export const TOOLS_STEP: OnboardingStep = {
  id: "tools",
  label: "Tools",
  Component: ToolsStep,
};
export const TWITCH_STEP: OnboardingStep = {
  id: "twitch",
  label: "Twitch",
  Component: TwitchStep,
};
export const FIRST_CLIPS_STEP: OnboardingStep = {
  id: "first-clips",
  label: "First clips",
  Component: FirstClipsStep,
};
