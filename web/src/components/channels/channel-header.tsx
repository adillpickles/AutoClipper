"use client";

import Link from "next/link";
import { useId, type ReactNode } from "react";

import { Button, FOCUS_RING } from "@/components/ui/button";
import { ChevronRightIcon } from "@/components/ui/icons";
import { Popover, usePopoverClose } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import { isYouTubeChannel } from "@/lib/api/channel";
import { libraryUrl } from "@/lib/library";
import type { TrackedChannel } from "@/lib/tracked-channels";

import { ChannelAvatar, WandIcon } from "./icons";
import { useLedgerWritable } from "./queue-ledger";
import { channelHref } from "./tracked-channels-bar";
import type { StateCounts } from "./vod-state";

/** "Process all" while it runs: how many it has sent of how many. */
export interface ProcessAllProgress {
  done: number;
  total: number;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

const STAT_LINK = `inline-flex items-center gap-1.5 rounded-[4px] transition-colors hover:text-ink-primary ${FOCUS_RING}`;

/** "● 5 processed  ● 2 in progress  ● 3 new": the first two open the Library on them. */
function Stats({
  login,
  counts,
  fresh,
}: {
  login: string;
  counts: StateCounts;
  fresh: number;
}) {
  const items: ReactNode[] = [];
  if (counts.analyzed > 0) {
    items.push(
      <Link
        key="done"
        href={libraryUrl({ state: "done", channel: login })}
        className={STAT_LINK}
      >
        <span
          aria-hidden="true"
          className="size-2 rounded-full bg-status-done"
        />
        {counts.analyzed} processed
      </Link>,
    );
  }
  if (counts.active > 0) {
    items.push(
      <Link
        key="active"
        href={libraryUrl({ state: "all", channel: login })}
        className={STAT_LINK}
      >
        <span
          aria-hidden="true"
          className="size-2 rounded-full bg-status-running motion-safe:animate-pulse"
        />
        {counts.active} in progress
      </Link>,
    );
  }
  if (fresh > 0) {
    items.push(
      <span key="new" className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
        {fresh} new
      </span>,
    );
  }
  if (items.length === 0) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink-secondary tabular-nums">
      {items}
    </p>
  );
}

/**
 * The "Auto-process new VODs" switch, with the one line that says when it works (or that it's
 * paused because this browser can't save its queue). Always shown: while the channel's VODs
 * aren't listed (loading, or the listing failed) it can't be turned on, since turning it on
 * remembers the newest one, but a switch that's on can always be turned off.
 */
function AutoSwitch({
  channel,
  listed,
  onChange,
}: {
  channel: TrackedChannel;
  listed: boolean;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  const on = channel.auto_process !== null;
  // The checker queues nothing it can't remember (a full or blocked localStorage).
  const paused = !useLedgerWritable();
  const waiting = !listed && !on;
  return (
    <div className="flex items-center gap-2.5">
      <Switch
        checked={on}
        disabled={waiting}
        onCheckedChange={onChange}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-note`}
      />
      <div className="flex min-w-0 flex-col">
        <span
          id={`${id}-label`}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-ink-primary"
        >
          Auto-process new VODs
          {on && !paused && (
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-accent motion-safe:animate-pulse"
            />
          )}
        </span>
        <span
          id={`${id}-note`}
          className={`text-2xs ${paused ? "text-status-warning" : "text-ink-tertiary"}`}
        >
          {paused
            ? "Paused: this browser can't save its queue"
            : waiting
              ? "Can be turned on once the VODs are listed"
              : "Runs while AutoClipper is open"}
        </span>
      </div>
    </div>
  );
}

function ProcessAllConfirm({
  count,
  noun,
  profileName,
  onConfirm,
}: {
  count: number;
  noun: "VOD" | "video";
  profileName: string | null;
  onConfirm: () => void;
}) {
  const close = usePopoverClose();
  const vods = plural(count, noun, `${noun}s`);
  return (
    <div className="flex w-72 flex-col gap-3 p-4">
      <p className="text-label font-semibold text-ink-primary">
        Process {vods}?
      </p>
      <p className="text-sm text-ink-secondary">
        {count === 1 ? "It joins" : "They join"} the queue and{" "}
        {count === 1 ? "runs" : "run one after another"}, with{" "}
        {profileName ? (
          <>
            your <span className="text-ink-primary">{profileName}</span> profile
          </>
        ) : (
          "your default profile"
        )}
        .
        {noun === "video" &&
          (count === 1
            ? " The whole video is downloaded and kept on this computer."
            : " Each whole video is downloaded and kept on this computer, which can take a lot of space.")}
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={close}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            close();
            onConfirm();
          }}
        >
          Process {count}
        </Button>
      </div>
    </div>
  );
}

/**
 * "Process all": queues every VOD of the channel that isn't processed or being processed. It
 * says how many and how they run before it starts, and how far it got while it sends them.
 */
function ProcessAllButton({
  count,
  noun,
  progress,
  profileName,
  onProcessAll,
}: {
  count: number;
  noun: "VOD" | "video";
  progress: ProcessAllProgress | null;
  profileName: string | null;
  onProcessAll: () => void;
}) {
  if (progress) {
    return (
      <Button
        variant="secondary"
        size="md"
        disabled
        aria-live="polite"
        className="tabular-nums"
      >
        <WandIcon className="motion-safe:animate-pulse" />
        Queuing {progress.done} of {progress.total}…
      </Button>
    );
  }
  if (count === 0) {
    return (
      <Tooltip content={`Every ${noun} here is processed or on its way`}>
        <Button variant="secondary" size="md" aria-disabled="true">
          <WandIcon />
          Process all
        </Button>
      </Tooltip>
    );
  }
  return (
    <Popover
      label="Process all"
      side="bottom"
      align="end"
      trigger={(props) => (
        <Button variant="primary" size="md" {...props}>
          <WandIcon />
          Process all
          <span className="-mr-1 inline-flex h-5 min-w-5 items-center justify-center rounded-pill bg-primary-ink/10 px-1.5 text-2xs font-semibold tabular-nums">
            {count}
          </span>
        </Button>
      )}
    >
      <ProcessAllConfirm
        count={count}
        noun={noun}
        profileName={profileName}
        onConfirm={onProcessAll}
      />
    </Popover>
  );
}

/**
 * A tracked channel's header above its VODs: the avatar and name, what's processed and in
 * progress (links into the Library, filtered to the channel), new VODs, the auto-process switch
 * (always there on a Twitch channel; YouTube's lists give no exact dates to tell new videos by) and "Process all" (once the VODs are listed). `variant="page"` is the channel's own page (a larger name, the page's
 * heading); `"row"` is a section of "All", where the name and "View all" open the channel.
 */
export function ChannelHeader({
  channel,
  variant,
  counts,
  fresh,
  processable,
  progress,
  profileName,
  listed,
  newestCreatedAt,
  vodCount,
  onProcessAll,
  onAutoChange,
  actions,
  headingId,
}: {
  channel: TrackedChannel;
  variant: "page" | "row";
  counts: StateCounts;
  /** New VODs since the last visit. */
  fresh: number;
  /** VODs "Process all" would queue. */
  processable: number;
  progress: ProcessAllProgress | null;
  profileName: string | null;
  /** The channel's VODs are listed (the switch and "Process all" need them). */
  listed: boolean;
  newestCreatedAt: string | null;
  /** How many VODs the listing has, for "View all" in a row (0 until it's listed). */
  vodCount: number;
  onProcessAll: () => void;
  onAutoChange: (on: boolean, newestCreatedAt: string | null) => void;
  /** More controls at the end (the link to the channel's own page). */
  actions?: ReactNode;
  headingId?: string;
}) {
  const page = variant === "page";
  const youtube = isYouTubeChannel(channel.login);
  const name = page ? (
    <h1
      id={headingId}
      className="truncate text-title font-semibold text-ink-primary sm:text-2xl"
    >
      {channel.display_name}
    </h1>
  ) : (
    <h2
      id={headingId}
      className="truncate text-base font-semibold text-ink-primary sm:text-label"
    >
      <Link
        href={channelHref(channel.login)}
        scroll={false}
        className={`rounded-[4px] hover:underline ${FOCUS_RING}`}
      >
        {channel.display_name}
      </Link>
    </h2>
  );

  return (
    <div className="flex flex-col gap-x-6 gap-y-3 lg:flex-row lg:items-center">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <ChannelAvatar channel={channel} size={page ? "xl" : "lg"} />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            {name}
            {!page && (
              <Link
                href={channelHref(channel.login)}
                scroll={false}
                aria-label={`View all from ${channel.display_name}`}
                className={`inline-flex shrink-0 items-center gap-0.5 rounded-[4px] text-sm text-ink-secondary tabular-nums transition-colors hover:text-ink-primary ${FOCUS_RING}`}
              >
                View all{vodCount > 0 ? ` ${vodCount}` : ""}
                <ChevronRightIcon className="size-3.5" />
              </Link>
            )}
          </div>
          <Stats login={channel.login} counts={counts} fresh={fresh} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        {!youtube && (
          <AutoSwitch
            channel={channel}
            listed={listed}
            onChange={(on) => onAutoChange(on, newestCreatedAt)}
          />
        )}
        {listed && (
          <ProcessAllButton
            count={processable}
            noun={youtube ? "video" : "VOD"}
            progress={progress}
            profileName={profileName}
            onProcessAll={onProcessAll}
          />
        )}
        {actions}
      </div>
    </div>
  );
}
