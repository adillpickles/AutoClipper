"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { Breadcrumbs, TopBarTitle } from "@/components/shell/top-bar-title";
import { Avatar } from "@/components/ui/avatar";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { useMounted } from "@/components/ui/floating";
import { IconButton, IconLink } from "@/components/ui/icon-button";
import {
  ChannelsIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FilmIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { Skeleton } from "@/components/ui/skeleton";
import { CredentialsHelp } from "@/components/setup/credentials-help";
import { parseChannel } from "@/lib/api/channel";
import {
  ApiRequestError,
  getApiClient,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import type { ChannelVod, ChannelVodsResponse, Job } from "@/lib/api/types";
import {
  isNewVod,
  markVodsSeen,
  TRACK_PARAM,
  untrackChannel,
  useTrackedChannels,
  type TrackedChannel,
} from "@/lib/tracked-channels";

import { SelectionBar } from "./selection-bar";
import { TrackChannelForm } from "./track-channel-form";
import { channelHref, TrackedChannelsBar } from "./tracked-channels-bar";
import {
  useChannelFeed,
  useJobStatuses,
  type ChannelLoad,
  type ChannelLoadError,
} from "./use-channel-feed";
import {
  defaultProfileJobOptions,
  droppedOptionsNotice,
  isSelectable,
  rejectedOptionFields,
  tileJobFrom,
  vodTileState,
  withoutOptionFields,
  type JobOptionField,
  type TileJobEntry,
  type VodTileState,
} from "./vod-state";
import { VodTile } from "./vod-tile";

/** VODs per channel in the "All" view's rows. */
export const ROW_VOD_COUNT = 6;

const GRID =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-3 gap-y-6";
// Up to six tiles side by side; narrower windows scroll the row sideways, with a fade on the
// side with more.
const ROW =
  "grid snap-x auto-cols-[78%] grid-flow-col gap-3 overflow-x-auto pb-2 [scrollbar-width:thin] min-[480px]:auto-cols-[max(13rem,calc((100%-3.75rem)/6))]";

/** Where the URL last brought the page, and whether a link asked to track its channel. */
interface Arrival {
  /** Counts arrivals, so the track field starts over for each one (and only then). */
  id: number;
  /** The `?channel=` it brought. */
  param: string | null;
  /** The URL still carries `&track=1` (the page drops it at once). */
  flag: boolean;
  /** Track the channel: a link asked for it, and it isn't tracked. */
  track: boolean;
}

interface ShownVod {
  vod: ChannelVod;
  state: VodTileState;
  isNew: boolean;
}

function shownVods(
  load: ChannelLoad | undefined,
  localJobs: Readonly<Record<string, string>>,
  jobs: Readonly<Record<string, TileJobEntry>>,
  limit?: number,
): ShownVod[] {
  if (load?.status !== "loaded") return [];
  const vods =
    limit === undefined ? load.data.vods : load.data.vods.slice(0, limit);
  return vods.map((vod) => ({
    vod,
    state: vodTileState(vod, localJobs[vod.video_id], jobs),
    isNew: isNewVod(load.seen, vod.video_id),
  }));
}

function countNew(load: ChannelLoad | undefined): number {
  if (load?.status !== "loaded" || load.seen === null) return 0;
  const seen = load.seen;
  return load.data.vods.filter((vod) => isNewVod(seen, vod.video_id)).length;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The Channels page: the tracked channels bar, then every channel's newest VODs ("All", one
 * row each) or one channel's full grid (`?channel=<login>`). "Select" turns on checkboxes and
 * a floating bar queues the chosen VODs with the default profile's options.
 */
export function ChannelsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const mounted = useMounted();
  const channels = useTrackedChannels();
  const logins = useMemo(
    () => channels.map((channel) => channel.login),
    [channels],
  );
  const rawParam = searchParams.get("channel")?.trim() || null;
  const trackFlag = searchParams.get(TRACK_PARAM) === "1";
  // A `?channel=` this page is leaving because its channel was just untracked here.
  const [leaving, setLeaving] = useState<string | null>(null);
  // Only a link that asks for it tracks a channel: the start page links to
  // `/channels?channel=<login>&track=1`, and the page drops the flag from the URL at once. The
  // page's own `?channel=` URLs (Back to one, or one that stays while another tab untracks its
  // channel) show the field filled in instead, and track nothing until "Track" is pressed.
  const [arrived, setArrived] = useState<Arrival | null>(null);
  if (mounted) {
    const newParam = arrived === null || arrived.param !== rawParam;
    if (newParam || (trackFlag && !arrived.flag)) {
      const login = rawParam ? parseChannel(rawParam) : null;
      setArrived({
        id: (arrived?.id ?? 0) + 1,
        param: rawParam,
        flag: trackFlag,
        track:
          trackFlag &&
          login !== null &&
          !channels.some((entry) => entry.login === login),
      });
      if (leaving !== rawParam) setLeaving(null);
    } else if (!trackFlag && arrived.flag) {
      // The flag left the URL (below); the request it made still stands.
      setArrived({ ...arrived, flag: false });
    }
  }

  // Drop `&track=1` once it's read, so the URL left in the history never tracks again.
  useEffect(() => {
    if (!mounted || !trackFlag) return;
    router.replace(channelHref(rawParam), { scroll: false });
  }, [mounted, trackFlag, rawParam, router]);
  const param = rawParam !== null && rawParam === leaving ? null : rawParam;
  const paramLogin = param ? parseChannel(param) : null;
  const selectedChannel =
    (paramLogin && channels.find((entry) => entry.login === paramLogin)) ||
    null;
  const selected = selectedChannel?.login ?? null;
  const { loads, reload, seed } = useChannelFeed(logins, selected);
  // A `?channel=` whose channel isn't tracked: the field, filled in (and looked up at once
  // when the URL just brought it).
  const orphanParam = mounted && param && !selectedChannel ? param : null;
  const autoTrack =
    orphanParam !== null &&
    arrived?.param === orphanParam &&
    arrived.track === true;

  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [queuing, setQueuing] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  // A quiet line when Analyze had to leave some of the profile's options out.
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  // Jobs this page queued, by VOD: newer than the listing's `active_job_id`.
  const [localJobs, setLocalJobs] = useState<Record<string, string>>({});

  // Switching channels leaves select mode.
  const [shownChannel, setShownChannel] = useState(selected);
  if (shownChannel !== selected) {
    setShownChannel(selected);
    setSelectMode(false);
    setSelectedIds(new Set());
    setQueueError(null);
    setQueueNotice(null);
  }

  const jobIds = useMemo(() => {
    const ids = new Set(Object.values(localJobs));
    for (const load of Object.values(loads)) {
      if (load.status !== "loaded") continue;
      for (const vod of load.data.vods) {
        if (vod.active_job_id) ids.add(vod.active_job_id);
      }
    }
    return [...ids];
  }, [loads, localJobs]);
  const { jobs, remember } = useJobStatuses(jobIds);

  // The tiles on screen per channel: one channel's whole listing, or six per row in "All".
  const shown = useMemo(() => {
    const byChannel: Record<string, ShownVod[]> = {};
    for (const { login } of channels) {
      if (selected && login !== selected) continue;
      byChannel[login] = shownVods(
        loads[login],
        localJobs,
        jobs,
        selected ? undefined : ROW_VOD_COUNT,
      );
    }
    return byChannel;
  }, [selected, channels, loads, localJobs, jobs]);
  const visible = useMemo(() => Object.values(shown).flat(), [shown]);

  // The selected VODs that are on screen and can still be queued, in display order.
  const chosen = useMemo(() => {
    const seen = new Set<string>();
    const result: ChannelVod[] = [];
    for (const { vod, state } of visible) {
      if (seen.has(vod.video_id)) continue;
      seen.add(vod.video_id);
      if (selectedIds.has(vod.video_id) && isSelectable(state)) {
        result.push(vod);
      }
    }
    return result;
  }, [visible, selectedIds]);
  const anySelectable = visible.some(({ state }) => isSelectable(state));

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setQueueError(null);
  }, []);

  useEffect(() => {
    if (!selectMode) return;
    // Open popovers and tooltips stop their own Escape before it reaches the window.
    function keydown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) exitSelectMode();
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [selectMode, exitSelectMode]);

  function setVodSelected(videoId: string, on: boolean) {
    setQueueError(null);
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (on) next.add(videoId);
      else next.delete(videoId);
      return next;
    });
  }

  function handleTracked(login: string, data: ChannelVodsResponse | null) {
    if (data) seed(data);
    // Tracked: the link that asked for it never tracks anything again.
    setArrived((previous) => previous && { ...previous, track: false });
    const href = channelHref(login);
    if (orphanParam) router.replace(href, { scroll: false });
    else router.push(href, { scroll: false });
  }

  function handleUntrack(channel: TrackedChannel) {
    // Leave its page first, so the `?channel=` left behind can't track it again.
    if (selected === channel.login && rawParam) {
      setLeaving(rawParam);
      router.replace("/channels", { scroll: false });
    }
    untrackChannel(channel.login);
  }

  async function analyzeChosen() {
    if (chosen.length === 0 || queuing) return;
    setQueuing(true);
    setQueueError(null);
    setQueueNotice(null);
    const client = getApiClient();
    const [profiles, health] = await Promise.all([
      client.getProfiles().catch(() => null),
      client.getHealth().catch(() => null),
    ]);
    const profile = defaultProfileJobOptions(profiles, health);
    let options = profile.options;
    const dropped = new Set<JobOptionField>(profile.dropped);
    const created: Job[] = [];
    const queued: Record<string, string> = {};
    const failed = new Set<string>();
    let serverMessage: string | null = null;
    for (const vod of chosen) {
      try {
        let job: Job | null = null;
        while (job === null) {
          try {
            job = (await client.createJob({ vod: vod.url, ...options })).job;
          } catch (error) {
            // An option the server rejects shouldn't block the analysis: leave out only the
            // fields it names (for the rest of the batch too) and send the others again.
            const rejected =
              error instanceof ApiRequestError &&
              error.error.code === "invalid_request"
                ? rejectedOptionFields(error.error.details, options)
                : [];
            if (rejected.length === 0) throw error;
            options = withoutOptionFields(options, rejected);
            for (const field of rejected) dropped.add(field);
          }
        }
        created.push(job);
        queued[vod.video_id] = job.job_id;
      } catch (error) {
        failed.add(vod.video_id);
        if (error instanceof ApiRequestError)
          serverMessage = error.error.message;
      }
    }
    // One update for the whole batch, so the status poll restarts once.
    for (const job of created) remember(tileJobFrom(job));
    if (created.length > 0) {
      setLocalJobs((previous) => ({ ...previous, ...queued }));
      setQueueNotice(droppedOptionsNotice([...dropped]));
    }
    setQueuing(false);
    if (failed.size === 0) {
      exitSelectMode();
      return;
    }
    setSelectedIds(failed);
    setQueueError(
      `Couldn't queue ${plural(failed.size, "VOD", "VODs")}. ${
        serverMessage ?? SERVER_UNREACHABLE_MESSAGE
      } They're still selected.`,
    );
  }

  const newCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const login of logins) counts[login] = countNew(loads[login]);
    return counts;
  }, [logins, loads]);

  const totalNew = Object.values(newCounts).reduce((sum, n) => sum + n, 0);

  const credentialsError = Object.values(loads).find(
    (load): load is { status: "error"; error: ChannelLoadError } =>
      load.status === "error" && load.error.kind === "no_credentials",
  )?.error;
  // In "All", one notice for the page when no channel could be listed (the server is down).
  const listingErrors = channels.map(({ login }) => loads[login]);
  const allListingsFailed =
    !selectedChannel &&
    listingErrors.length > 0 &&
    listingErrors.every(
      (load) => load?.status === "error" && load.error.kind === "unavailable",
    );
  const pageError =
    allListingsFailed && listingErrors[0]?.status === "error"
      ? listingErrors[0].error
      : undefined;

  // The VODs on screen count as seen for the next visit's "New" marks (not the rest of the
  // listing, which a row doesn't show).
  const tilesOnScreen = mounted && !orphanParam && !credentialsError;
  useEffect(() => {
    if (!tilesOnScreen) return;
    for (const [login, vods] of Object.entries(shown)) {
      if (vods.length === 0) continue;
      markVodsSeen(
        login,
        vods.map(({ vod }) => vod.video_id),
      );
    }
  }, [tilesOnScreen, shown]);

  if (!mounted) return <PageSkeleton />;

  const heading = (
    <h1 className="sr-only">
      {selectedChannel ? selectedChannel.display_name : "Channels"}
    </h1>
  );

  if (channels.length === 0 || orphanParam) {
    return (
      <div className="flex flex-1 flex-col gap-6">
        {heading}
        {channels.length > 0 && (
          <TrackedChannelsBar
            channels={channels}
            selected={null}
            allSelected={false}
            newCounts={newCounts}
            onUntrack={handleUntrack}
            onTracked={handleTracked}
          />
        )}
        {/* A new field for each arrival only: tracking from it (or its lookup ending) mustn't
            reset it to the URL's channel before the URL moves on. */}
        <TrackFirstChannel
          key={`${orphanParam ?? ""}:${arrived?.id ?? 0}`}
          initialValue={orphanParam ?? ""}
          autoSubmit={autoTrack}
          belowBar={channels.length > 0}
          onTracked={handleTracked}
        />
      </div>
    );
  }

  const selectedLoad = selected ? loads[selected] : undefined;

  return (
    <div className="flex flex-col gap-5 sm:gap-6">
      {heading}
      {selectedChannel && (
        <TopBarTitle>
          <Breadcrumbs
            items={[
              { label: "Channels", href: "/channels" },
              {
                label: selectedChannel.display_name,
                icon: (
                  <Avatar
                    src={selectedChannel.profile_image_url}
                    name={selectedChannel.display_name}
                    size="xs"
                    decorative
                  />
                ),
              },
            ]}
          />
        </TopBarTitle>
      )}

      <TrackedChannelsBar
        channels={channels}
        selected={selected}
        allSelected={selected === null}
        newCounts={newCounts}
        onUntrack={handleUntrack}
        onTracked={handleTracked}
      />

      <div className="flex min-h-9 items-center justify-between gap-3">
        <p className="min-w-0 truncate text-sm text-ink-secondary tabular-nums">
          {selectedChannel
            ? selectedLoad?.status === "loaded" &&
              selectedLoad.data.vods.length > 0 &&
              (selectedLoad.data.truncated
                ? `${selectedLoad.data.vods.length} most recent past broadcasts`
                : plural(
                    selectedLoad.data.vods.length,
                    "past broadcast",
                    "past broadcasts",
                  ))
            : `${plural(channels.length, "channel", "channels")}${
                totalNew > 0 ? ` · ${totalNew} new` : ""
              }`}
        </p>
        <div className="flex shrink-0 items-center gap-1">
          {selectedChannel && (
            <IconLink
              href={`https://www.twitch.tv/${selectedChannel.login}/videos`}
              target="_blank"
              rel="noopener noreferrer"
              label="Open on Twitch"
            >
              <ExternalLinkIcon />
            </IconLink>
          )}
          <IconButton
            label="Refresh"
            onClick={() => reload(selected ?? undefined)}
          >
            <RefreshIcon />
          </IconButton>
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={selectMode}
            disabled={!selectMode && !anySelectable}
            onClick={() => {
              if (selectMode) exitSelectMode();
              else {
                setQueueNotice(null);
                setSelectMode(true);
              }
            }}
          >
            <CheckCircleIcon />
            {selectMode ? "Cancel" : "Select"}
          </Button>
        </div>
      </div>
      {queueNotice && (
        <p role="status" className="-mt-3 text-sm text-ink-tertiary">
          {queueNotice}
        </p>
      )}

      {credentialsError ? (
        <CredentialsMissing error={credentialsError} onRetry={() => reload()} />
      ) : pageError ? (
        <ErrorState
          alert
          title="Couldn't load your channels"
          message={pageError.message}
          primaryAction={
            <Button variant="primary" size="md" onClick={() => reload()}>
              Try again
            </Button>
          }
          className="mx-auto w-full max-w-2xl"
        />
      ) : selectedChannel ? (
        <ChannelGrid
          channel={selectedChannel}
          load={selectedLoad}
          vods={visible}
          selectMode={selectMode}
          selectedIds={selectedIds}
          onSelectedChange={setVodSelected}
          onRetry={() => reload(selectedChannel.login)}
          onUntrack={() => handleUntrack(selectedChannel)}
        />
      ) : (
        <div className="flex flex-col gap-8">
          {channels.map((channel) => (
            <ChannelRow
              key={channel.login}
              channel={channel}
              load={loads[channel.login]}
              vods={shown[channel.login] ?? []}
              selectMode={selectMode}
              selectedIds={selectedIds}
              onSelectedChange={setVodSelected}
              onRetry={() => reload(channel.login)}
              onUntrack={() => handleUntrack(channel)}
            />
          ))}
        </div>
      )}

      {selectMode && (
        <SelectionBar
          count={chosen.length}
          queuing={queuing}
          error={queueError}
          onClear={() => {
            setSelectedIds(new Set());
            setQueueError(null);
          }}
          onAnalyze={() => void analyzeChosen()}
        />
      )}
      {/* Room for the floating bar under the last tiles. */}
      {selectMode && <div aria-hidden="true" className="h-16" />}
    </div>
  );
}

function TrackFirstChannel({
  initialValue,
  autoSubmit,
  belowBar,
  onTracked,
}: {
  initialValue: string;
  autoSubmit: boolean;
  /** The tracked channels bar is above, so the field sits higher. */
  belowBar: boolean;
  onTracked: (login: string, data: ChannelVodsResponse | null) => void;
}) {
  return (
    <section
      aria-labelledby="track-channel-heading"
      // Level with the start page's composer (its top at 16vh), so the field sits about 30 %
      // down the window.
      className={`flex flex-col items-center gap-5 px-1 pb-16 ${
        belowBar ? "pt-8 sm:pt-12" : "pt-4 sm:pt-[calc(16vh-1.25rem)]"
      }`}
    >
      <span aria-hidden="true" className="text-ink-tertiary">
        <ChannelsIcon className="size-8" />
      </span>
      <div className="flex items-center gap-1">
        <h2
          id="track-channel-heading"
          className="text-title font-semibold text-ink-primary"
        >
          Track a channel
        </h2>
        <InfoTip label="About tracked channels">
          Track the streamers you clip. Their newest past broadcasts show up
          here with what&apos;s new, analyzed or in progress, and you can queue
          several at once. The list stays in this browser.
        </InfoTip>
      </div>
      <div className="w-full max-w-xl">
        <TrackChannelForm
          variant="hero"
          initialValue={initialValue}
          autoSubmit={autoSubmit}
          onTracked={onTracked}
        />
      </div>
    </section>
  );
}

function CredentialsMissing({
  error,
  onRetry,
}: {
  error: ChannelLoadError;
  onRetry: () => void;
}) {
  return (
    <ErrorState
      tone="signal"
      title="Twitch credentials needed"
      message={error.message}
      primaryAction={<CredentialsHelp missing={error.missing} />}
      secondaryAction={
        <Button variant="secondary" size="md" onClick={onRetry}>
          Try again
        </Button>
      }
      className="mx-auto w-full max-w-2xl"
    />
  );
}

interface ChannelSectionProps {
  channel: TrackedChannel;
  load: ChannelLoad | undefined;
  vods: ShownVod[];
  selectMode: boolean;
  selectedIds: ReadonlySet<string>;
  onSelectedChange: (videoId: string, selected: boolean) => void;
  onRetry: () => void;
  onUntrack: () => void;
}

function tiles(
  { vods, selectMode, selectedIds, onSelectedChange }: ChannelSectionProps,
  itemClass: string,
) {
  return vods.map(({ vod, state, isNew }) => (
    <li key={vod.video_id} className={itemClass}>
      <VodTile
        vod={vod}
        state={state}
        isNew={isNew}
        selectMode={selectMode}
        selected={selectedIds.has(vod.video_id)}
        onSelectedChange={(on) => onSelectedChange(vod.video_id, on)}
      />
    </li>
  ));
}

function TileSkeletons({
  count,
  itemClass,
}: {
  count: number;
  itemClass: string;
}) {
  return Array.from({ length: count }, (_, index) => (
    <li
      key={index}
      aria-hidden="true"
      className={`flex flex-col gap-2 ${itemClass}`}
    >
      <Skeleton className="aspect-video w-full rounded-card" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-3 w-1/3" />
    </li>
  ));
}

/** "All": one row per channel with its name, "View all ›" and up to six VODs. */
function ChannelRow(props: ChannelSectionProps) {
  const { channel, load, vods, onRetry, onUntrack } = props;
  const headingId = useId();
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLUListElement>();
  return (
    <section
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <Avatar
          src={channel.profile_image_url}
          name={channel.display_name}
          size="md"
          decorative
        />
        <h2
          id={headingId}
          className="truncate text-base font-semibold text-ink-primary"
        >
          {channel.display_name}
        </h2>
        <Link
          href={channelHref(channel.login)}
          scroll={false}
          aria-label={`View all from ${channel.display_name}`}
          className={`inline-flex shrink-0 items-center gap-0.5 rounded-[4px] text-sm text-ink-secondary transition-colors hover:text-ink-primary ${FOCUS_RING}`}
        >
          View all
          <ChevronRightIcon className="size-3.5" />
        </Link>
      </div>

      {load === undefined || load.status === "loading" ? (
        <ul
          role="list"
          aria-busy="true"
          aria-label={`Loading ${channel.display_name}`}
          className={ROW}
        >
          <TileSkeletons count={ROW_VOD_COUNT} itemClass="snap-start" />
        </ul>
      ) : load.status === "error" ? (
        <RowMessage
          text={
            load.error.kind === "not_found"
              ? `${load.error.message}`
              : `Couldn't load ${channel.display_name}. ${load.error.message}`
          }
          action={
            load.error.kind === "not_found" ? (
              <Button variant="ghost" size="sm" onClick={onUntrack}>
                Untrack
              </Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={onRetry}>
                Try again
              </Button>
            )
          }
        />
      ) : vods.length === 0 ? (
        <p className="flex min-h-14 items-center gap-2 text-sm text-ink-secondary">
          <FilmIcon className="size-4 text-ink-tertiary" />
          No past broadcasts yet.
        </p>
      ) : (
        <ul
          ref={fadeTarget}
          role="list"
          aria-label={`${channel.display_name}'s newest VODs`}
          style={fadeStyle}
          className={ROW}
        >
          {tiles(props, "min-w-0 snap-start")}
        </ul>
      )}
    </section>
  );
}

/** A row that couldn't load: the reason and a way out. */
function RowMessage({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 rounded-card bg-surface-panel px-4 py-3">
      <p className="text-sm text-ink-primary">{text}</p>
      {action}
    </div>
  );
}

/** One channel: its full grid of recent VODs, newest first. */
function ChannelGrid(props: ChannelSectionProps) {
  const { channel, load, vods, onRetry, onUntrack } = props;
  if (load === undefined || load.status === "loading") {
    return (
      <ul
        role="list"
        aria-busy="true"
        aria-label={`Loading ${channel.display_name}`}
        className={GRID}
      >
        <TileSkeletons count={12} itemClass="" />
      </ul>
    );
  }
  if (load.status === "error") {
    return load.error.kind === "not_found" ? (
      <ErrorState
        tone="signal"
        title="Channel not found"
        message={load.error.message}
        primaryAction={
          <Button variant="secondary" size="md" onClick={onRetry}>
            Try again
          </Button>
        }
        secondaryAction={
          <Button variant="danger" size="md" onClick={onUntrack}>
            Untrack
          </Button>
        }
        className="mx-auto w-full max-w-2xl"
      />
    ) : (
      <ErrorState
        alert
        title={`Couldn't load ${channel.display_name}`}
        message={load.error.message}
        primaryAction={
          <Button variant="primary" size="md" onClick={onRetry}>
            Try again
          </Button>
        }
        className="mx-auto w-full max-w-2xl"
      />
    );
  }
  if (vods.length === 0) {
    return (
      <EmptyState
        icon={<FilmIcon />}
        title={`${channel.display_name} has no past broadcasts yet.`}
      />
    );
  }
  return (
    <ul
      role="list"
      aria-label={`${channel.display_name}'s VODs`}
      className={GRID}
    >
      {tiles(props, "min-w-0")}
    </ul>
  );
}

function PageSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading channels"
      className="flex flex-col gap-6"
    >
      <div className="flex gap-2">
        {Array.from({ length: 4 }, (_, index) => (
          <div
            key={index}
            className="flex w-[4.75rem] flex-col items-center gap-2 pt-1"
          >
            <Skeleton className="size-16 rounded-full" />
            <Skeleton className="h-3 w-12" />
          </div>
        ))}
      </div>
      <ul role="list" className={GRID}>
        <TileSkeletons count={6} itemClass="" />
      </ul>
    </div>
  );
}
