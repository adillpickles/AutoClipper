"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { CloseIcon, GridIcon, PlusIcon } from "@/components/ui/icons";
import { Popover, usePopoverClose } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { isYouTubeChannel } from "@/lib/api/channel";
import type { ChannelVodsResponse } from "@/lib/api/types";
import {
  MAX_TRACKED_CHANNELS,
  type TrackedChannel,
} from "@/lib/tracked-channels";

import { ChannelAvatar } from "./icons";
import { TrackChannelForm } from "./track-channel-form";

/** A channel's name for screen readers: the same one can be on both sites. */
function spokenName(channel: TrackedChannel): string {
  return isYouTubeChannel(channel.login)
    ? `${channel.display_name} on YouTube`
    : channel.display_name;
}

/** `/channels` for "All", `/channels?channel=<key>` for one channel. */
export function channelHref(login: string | null): string {
  return login ? `/channels?channel=${encodeURIComponent(login)}` : "/channels";
}

const ITEM =
  "group/chan relative flex w-[4.75rem] shrink-0 snap-start flex-col items-center";
const LINK = `flex w-full flex-col items-center gap-2 rounded-card pt-1 pb-0.5 ${FOCUS_RING}`;
const RING =
  "flex size-[4.25rem] items-center justify-center rounded-full outline-2 outline-offset-0 transition-[outline-color] duration-150";
const NAME = "max-w-full truncate px-0.5 text-sm";

function ringClass(selected: boolean): string {
  return selected
    ? "outline-accent"
    : "outline-transparent group-hover/chan:outline-border-strong";
}

function nameClass(selected: boolean): string {
  return selected
    ? "font-medium text-ink-primary"
    : "text-ink-secondary group-hover/chan:text-ink-primary";
}

/**
 * The row of tracked channels at the top of the page, like a stories row: "All" first, then a
 * round avatar with the name for each channel (the selected one outlined in the accent), then
 * "+" to track another. Hovering or focusing an avatar shows a ✕ that untracks it, and a white
 * dot marks a channel with new VODs. Scrolls sideways when it doesn't fit, with a fade on the
 * side with more. "All" is marked only while the page shows it (not while it shows the track
 * field for a channel that isn't tracked).
 */
export function TrackedChannelsBar({
  channels,
  selected,
  allSelected,
  newCounts,
  onUntrack,
  onTracked,
}: {
  channels: readonly TrackedChannel[];
  /** The selected channel's key, if one is showing. */
  selected: string | null;
  /** "All" is showing. */
  allSelected: boolean;
  /** How many new VODs each channel has, for the screen-reader names. */
  newCounts: Readonly<Record<string, number>>;
  onUntrack: (channel: TrackedChannel) => void;
  onTracked: (login: string, data: ChannelVodsResponse | null) => void;
}) {
  const full = channels.length >= MAX_TRACKED_CHANNELS;
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLUListElement>();
  return (
    <nav aria-label="Tracked channels" className="-mx-1 min-w-0">
      <ul
        ref={fadeTarget}
        role="list"
        style={fadeStyle}
        className="flex snap-x [scrollbar-width:thin] gap-2 overflow-x-auto px-1 pt-1 pb-2"
      >
        <li className={ITEM}>
          <Link
            href={channelHref(null)}
            scroll={false}
            aria-current={allSelected ? "page" : undefined}
            className={LINK}
          >
            <span className={`${RING} ${ringClass(allSelected)}`}>
              <span className="flex size-16 items-center justify-center rounded-full bg-surface-control text-ink-secondary transition-colors group-hover/chan:bg-surface-elevated group-hover/chan:text-ink-primary">
                <GridIcon className="size-6" />
              </span>
            </span>
            <span className={`${NAME} ${nameClass(allSelected)}`}>All</span>
          </Link>
        </li>

        {channels.map((channel) => {
          const isSelected = channel.login === selected;
          const fresh = newCounts[channel.login] ?? 0;
          return (
            <li key={channel.login} className={ITEM}>
              <Link
                href={channelHref(channel.login)}
                scroll={false}
                aria-current={isSelected ? "page" : undefined}
                aria-label={
                  fresh > 0
                    ? `${spokenName(channel)}, ${fresh} new`
                    : spokenName(channel)
                }
                className={LINK}
              >
                <span className={`${RING} ${ringClass(isSelected)}`}>
                  <ChannelAvatar channel={channel} size="2xl" />
                </span>
                <span className={`${NAME} ${nameClass(isSelected)}`}>
                  {channel.display_name}
                </span>
              </Link>
              {fresh > 0 && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1.5 left-3 size-3 rounded-full border-2 border-surface-canvas bg-ink-primary"
                />
              )}
              <UntrackButton
                channel={channel}
                selected={isSelected}
                onUntrack={onUntrack}
              />
            </li>
          );
        })}

        <li className={ITEM}>
          <AddChannelButton full={full} onTracked={onTracked} />
        </li>
      </ul>
    </nav>
  );
}

function UntrackButton({
  channel,
  selected,
  onUntrack,
}: {
  channel: TrackedChannel;
  selected: boolean;
  onUntrack: (channel: TrackedChannel) => void;
}) {
  // Hidden, it takes no clicks: a tap near an avatar's edge never untracks it. A mouse shows
  // it on hover, the keyboard on focus, and a touch screen only on the selected channel.
  return (
    <button
      type="button"
      aria-label={`Untrack ${spokenName(channel)}`}
      onClick={() => onUntrack(channel)}
      className={`pointer-events-none absolute top-0.5 right-1 inline-flex size-6 items-center justify-center rounded-full border border-border-strong bg-surface-elevated text-ink-secondary opacity-0 transition-[opacity,color] duration-150 group-has-focus-visible/chan:pointer-events-auto group-has-focus-visible/chan:opacity-100 hover:text-ink-primary pointer-fine:group-hover/chan:pointer-events-auto pointer-fine:group-hover/chan:opacity-100 ${
        selected
          ? "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"
          : ""
      } ${FOCUS_RING}`}
    >
      <CloseIcon className="size-3.5" />
    </button>
  );
}

function AddChannelButton({
  full,
  onTracked,
}: {
  full: boolean;
  onTracked: (login: string, data: ChannelVodsResponse | null) => void;
}) {
  const plus = (
    <span className={`${RING} outline-transparent`}>
      <span className="flex size-16 items-center justify-center rounded-full border border-dashed border-border-strong text-ink-secondary transition-colors group-hover/chan:border-ink-tertiary group-hover/chan:text-ink-primary group-aria-expanded/add:border-accent group-aria-expanded/add:text-ink-primary">
        <PlusIcon className="size-6" />
      </span>
    </span>
  );
  const label = (
    <span className={`${NAME} text-ink-secondary`} aria-hidden="true">
      Add
    </span>
  );

  if (full) {
    return (
      <Tooltip
        content={`You can track up to ${MAX_TRACKED_CHANNELS} channels`}
        side="bottom"
      >
        <button
          type="button"
          aria-disabled="true"
          aria-label="Track a channel"
          className={`${LINK} cursor-not-allowed opacity-45`}
        >
          {plus}
          {label}
        </button>
      </Tooltip>
    );
  }

  return (
    <Popover
      label="Track a channel"
      side="bottom"
      align="start"
      trigger={(props) => (
        <button
          type="button"
          aria-label="Track a channel"
          {...props}
          className={`group/add ${LINK}`}
        >
          {plus}
          {label}
        </button>
      )}
    >
      <PopoverForm onTracked={onTracked} />
    </Popover>
  );
}

function PopoverForm({
  onTracked,
}: {
  onTracked: (login: string, data: ChannelVodsResponse | null) => void;
}): ReactNode {
  const close = usePopoverClose();
  return (
    <TrackChannelForm
      variant="popover"
      onTracked={(login, data) => {
        close();
        onTracked(login, data);
      }}
    />
  );
}
