"use client";

import Link from "next/link";

import { profileIcon } from "@/components/start/preset-row";
import { Button, FOCUS_RING } from "@/components/ui/button";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EditIcon,
} from "@/components/ui/icons";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/progress";
import type { Profile } from "@/lib/api/types";
import { formatTime } from "@/lib/format";

import { formatSpan, summaryItems, type SetupDraft } from "./setup-options";

export type SubmitPhase =
  | { kind: "idle" }
  | { kind: "uploading"; percent: number | null }
  | { kind: "creating" };

/** The white main action: "Find moments", or what it's waiting for. */
export function FindMomentsButton({
  phase,
  disabled,
  onClick,
  className = "",
}: {
  phase: SubmitPhase;
  disabled: boolean;
  onClick: () => void;
  className?: string;
}) {
  const busy = phase.kind !== "idle";
  return (
    <Button
      size="lg"
      onClick={onClick}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={className}
    >
      {busy && <Spinner className="size-4" />}
      {phase.kind === "uploading"
        ? `Uploading${phase.percent === null ? "" : ` ${phase.percent}%`}…`
        : phase.kind === "creating"
          ? "Starting…"
          : "Find moments"}
    </Button>
  );
}

/** The profile dropdown: choosing one resets the outputs to it. */
export function ProfileMenu({
  profiles,
  profile,
  edited,
  onSelect,
}: {
  profiles: readonly Profile[];
  profile: Profile;
  edited: boolean;
  onSelect: (profileId: string) => void;
}) {
  return (
    <Menu
      label="Preset"
      align="start"
      matchTriggerWidth
      trigger={(props) => (
        <button
          type="button"
          {...props}
          aria-label={`Preset: ${profile.name}${edited ? " (edited)" : ""}`}
          className={`flex h-10 w-full items-center gap-2.5 rounded-card bg-surface-control pr-2.5 pl-1.5 text-left text-sm font-medium text-ink-primary transition-colors hover:bg-surface-elevated aria-expanded:bg-surface-elevated ${FOCUS_RING}`}
        >
          <span
            aria-hidden="true"
            className="flex size-7 items-center justify-center rounded-control bg-surface-elevated text-ink-secondary"
          >
            {profileIcon(profile, "size-3.5")}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {profile.name}
            {edited && (
              <span className="font-normal text-ink-tertiary"> · edited</span>
            )}
          </span>
          <ChevronDownIcon className="size-4 text-ink-secondary" />
        </button>
      )}
    >
      {profiles.map((option) => (
        <MenuItem
          key={option.profile_id}
          icon={profileIcon(option)}
          checked={option.profile_id === profile.profile_id}
          onSelect={() => onSelect(option.profile_id)}
        >
          {option.name}
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem href="/settings" icon={<EditIcon />}>
        Edit presets
      </MenuItem>
    </Menu>
  );
}

/**
 * The summary beside the sections: the preset, what the job will do, and "Find moments". Below
 * 900px it sits under the sections and the button moves to `MobileSubmitBar`.
 */
export function SetupSummary({
  profiles,
  profile,
  edited,
  draft,
  phase,
  canSubmit,
  blockedReason,
  error,
  existingJobId,
  onProfile,
  onSubmit,
}: {
  profiles: readonly Profile[];
  profile: Profile;
  edited: boolean;
  draft: SetupDraft;
  phase: SubmitPhase;
  canSubmit: boolean;
  /** Why the button is off, when it is. */
  blockedReason: string | null;
  error: string | null;
  existingJobId: string | null;
  onProfile: (profileId: string) => void;
  onSubmit: () => void;
}) {
  return (
    <aside
      aria-labelledby="summary-heading"
      className="flex flex-col gap-4 min-[900px]:sticky min-[900px]:top-16 min-[900px]:self-start"
    >
      <h2
        id="summary-heading"
        className="text-sm font-medium text-ink-secondary"
      >
        Summary
      </h2>
      <ProfileMenu
        profiles={profiles}
        profile={profile}
        edited={edited}
        onSelect={onProfile}
      />
      <dl className="flex flex-col gap-2 text-sm">
        {summaryItems(draft).map((item) => (
          <div
            key={item.label}
            className="flex items-baseline justify-between gap-3"
          >
            <dt className="text-ink-secondary">{item.label}</dt>
            <dd className="text-right text-ink-primary tabular-nums">
              {item.value}
            </dd>
          </div>
        ))}
      </dl>
      <hr className="border-border-subtle max-[899px]:hidden" />
      <FindMomentsButton
        phase={phase}
        disabled={!canSubmit}
        onClick={onSubmit}
        className="w-full max-[899px]:hidden"
      />
      {error && (
        <p role="alert" className="text-sm text-status-failed">
          {error}
        </p>
      )}
      {blockedReason && !error && (
        <p className="text-sm text-ink-tertiary">{blockedReason}</p>
      )}
      {existingJobId && (
        <p className="flex flex-wrap items-center gap-x-1.5 text-sm text-ink-secondary">
          <CheckIcon className="size-3.5 text-status-done" />
          Analyzed before
          <span aria-hidden="true">·</span>
          <Link
            href={`/jobs/${existingJobId}/results`}
            className={`inline-flex items-center rounded-pill font-medium text-ink-primary hover:underline ${FOCUS_RING}`}
          >
            Open results
            <ChevronRightIcon className="size-3.5" />
          </Link>
        </p>
      )}
    </aside>
  );
}

/**
 * Below 900px: a bar stuck to the bottom with the preset, the range and the button. A submit
 * error or the reason the button is off replaces the range line, so it's seen next to the
 * button (the summary that also says it is further up the page). Screen readers get the error
 * from the summary's alert, so the bar's copy isn't announced again.
 */
export function MobileSubmitBar({
  profile,
  draft,
  phase,
  canSubmit,
  blockedReason,
  error,
  onSubmit,
}: {
  profile: Profile;
  draft: SetupDraft;
  phase: SubmitPhase;
  canSubmit: boolean;
  blockedReason: string | null;
  error: string | null;
  onSubmit: () => void;
}) {
  const message = error ?? blockedReason;
  return (
    <div
      data-testid="mobile-submit-bar"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-border-subtle bg-surface-sidebar/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md min-[900px]:hidden"
    >
      <div className="mx-auto flex max-w-[35rem] items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-ink-primary">
            {profile.name}
          </p>
          {message ? (
            <p
              data-testid="mobile-submit-message"
              className={`line-clamp-2 text-sm ${
                error ? "text-status-failed" : "text-ink-secondary"
              }`}
            >
              {message}
            </p>
          ) : (
            <p className="truncate text-sm text-ink-secondary tabular-nums">
              {formatTime(draft.rangeStartS)}–{formatTime(draft.rangeEndS)} ·{" "}
              {formatSpan(draft.rangeEndS - draft.rangeStartS)}
            </p>
          )}
        </div>
        <FindMomentsButton
          phase={phase}
          disabled={!canSubmit}
          onClick={onSubmit}
        />
      </div>
    </div>
  );
}
