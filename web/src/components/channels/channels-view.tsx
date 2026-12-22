"use client";

import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { useMounted } from "@/components/ui/floating";
import { IconButton, IconLink } from "@/components/ui/icon-button";
import {
  AlertCircleIcon,
  CheckCircleIcon,
  CloseIcon,
  ExternalLinkIcon,
  FilmIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { CredentialsHelp } from "@/components/setup/credentials-help";
import { channelText, isYouTubeChannel, parseChannel } from "@/lib/api/channel";
import { getApiClient, SERVER_UNREACHABLE_MESSAGE } from "@/lib/api/client";
import type { ChannelVod, ChannelVodsResponse, Job } from "@/lib/api/types";
import { isYouTubeVideoId } from "@/lib/api/vod";
import { loadProfiles, pickProfile } from "@/lib/profiles";
import { useMediaQuery } from "@/lib/use-media-query";
import {
  isNewVod,
  markVodsSeen,
  setAutoProcess,
  TRACK_PARAM,
  untrackChannel,
  useTrackedChannels,
  type TrackedChannel,
} from "@/lib/tracked-channels";

import { ChannelHeader, type ProcessAllProgress } from "./channel-header";
import { loadDefaultOptions, MAX_QUEUE_BATCH, queueVods } from "./queue";
import { useLedger } from "./queue-ledger";
import { SelectionBar } from "./selection-bar";
import { TrackHero } from "./track-hero";
import { channelHref, TrackedChannelsBar } from "./tracked-channels-bar";
import {
  useChannelFeed,
  useJobStatuses,
  type ChannelLoad,
  type ChannelLoadError,
} from "./use-channel-feed";
import { useFinishedJobs } from "./use-finished-jobs";
import {
  countStates,
  droppedOptionsNotice,
  isSelectable,
  MISSING_JOB,
  tileJobFrom,
  vodTileState,
  type StateCounts,
  type TileJobEntry,
  type VodTileState,
} from "./vod-state";
import { VodTile } from "./vod-tile";

/** The most VODs a channel shows in "All" (a phone's swipe row; two rows of six on a wide window). */
export const ROW_VOD_COUNT = 12;

/** One channel's page: as many big tiles as fit across, 17rem at least. */
const GRID =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))] gap-x-4 gap-y-7";
/**
 * "All": two whole rows of the same tiles from a tablet up (`useRowVodCount` says how many fit),
 * a row that swipes sideways on a phone, with a fade on the side with more.
 */
const ROW =
  "grid gap-x-4 gap-y-7 max-sm:snap-x max-sm:auto-cols-[78%] max-sm:grid-flow-col max-sm:overflow-x-auto max-sm:pb-2 max-sm:[scrollbar-width:thin] sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 min-[1920px]:grid-cols-6";
const ROW_ITEM = "min-w-0 max-sm:snap-start";

/** How many tiles make two rows of `ROW` at this window's width (a phone swipes through all). */
function useRowVodCount(): number {
  const six = useMediaQuery("(min-width: 1920px)");
  const five = useMediaQuery("(min-width: 96rem)");
  const four = useMediaQuery("(min-width: 80rem)");
  const three = useMediaQuery("(min-width: 48rem)");
  const two = useMediaQuery("(min-width: 40rem)");
  const columns = six ? 6 : five ? 5 : four ? 4 : three ? 3 : two ? 2 : 0;
  return columns === 0 ? ROW_VOD_COUNT : columns * 2;
}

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

/** Everything the page knows about one channel's listing. */
interface ChannelState {
  vods: ShownVod[];
  counts: StateCounts;
  /** The VODs "Process all" would queue, newest first. */
  processable: ChannelVod[];
  fresh: number;
  newestCreatedAt: string | null;
}

const EMPTY_COUNTS: StateCounts = { analyzed: 0, active: 0, open: 0 };

function channelState(
  load: ChannelLoad | undefined,
  localJobs: Readonly<Record<string, string>>,
  jobs: Readonly<Record<string, TileJobEntry>>,
  finished: Readonly<Record<string, string | null>>,
  starting: ReadonlySet<string>,
): ChannelState {
  if (load?.status !== "loaded") {
    return {
      vods: [],
      counts: EMPTY_COUNTS,
      processable: [],
      fresh: 0,
      newestCreatedAt: null,
    };
  }
  const vods = load.data.vods.map((vod) => ({
    vod,
    state: vodTileState(
      vod,
      localJobs[vod.video_id],
      jobs,
      finished[vod.video_id] ?? null,
    ),
    isNew: isNewVod(load.seen, vod.video_id),
  }));
  let newest: string | null = null;
  for (const { vod } of vods) {
    if (
      vod.created_at !== null &&
      (newest === null || Date.parse(vod.created_at) > Date.parse(newest))
    ) {
      newest = vod.created_at;
    }
  }
  return {
    vods,
    counts: countStates(vods.map(({ state }) => state)),
    processable: vods
      .filter(
        ({ vod, state }) => isSelectable(state) && !starting.has(vod.video_id),
      )
      .map(({ vod }) => vod)
      .slice(0, MAX_QUEUE_BATCH),
    fresh: vods.filter(({ isNew }) => isNew).length,
    newestCreatedAt: newest,
  };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The default profile's name, for the process buttons ("Process now with Clips"). */
function useDefaultProfileName(): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void loadProfiles().then((settings) => {
      if (alive) setName(pickProfile(settings, null).name);
    });
    return () => {
      alive = false;
    };
  }, []);
  return name;
}

/**
 * The Channels page: the tracked channels bar, then every channel's newest VODs ("All": a header
 * and two rows each) or one channel's full grid (`?channel=<login>`). Every tile leads somewhere:
 * its results, its progress, or (with no job) the setup page, with a button that processes it at
 * once. Each channel can "Process all" its VODs and turn on "Auto-process new VODs" (the shell
 * checks while the app is open). "Select" turns on checkboxes and a floating bar queues the
 * chosen VODs. All of them queue with the default profile's options.
 */
export function ChannelsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const mounted = useMounted();
  const toast = useToast();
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

  const profileName = useDefaultProfileName();
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [queuing, setQueuing] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  // A quiet line when queuing had to leave some of the profile's options out.
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  // Jobs this page queued, by VOD: newer than the listing's `active_job_id`.
  const [pageJobs, setPageJobs] = useState<Record<string, string>>({});
  // VODs whose request is on its way.
  const [starting, setStarting] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // "Process all" while it sends, by channel.
  const [processing, setProcessing] = useState<
    Record<string, ProcessAllProgress>
  >({});

  // Switching channels leaves select mode.
  const [shownChannel, setShownChannel] = useState(selected);
  if (shownChannel !== selected) {
    setShownChannel(selected);
    setSelectMode(false);
    setSelectedIds(new Set());
    setQueueError(null);
    setQueueNotice(null);
  }

  // Jobs this browser queued for the listed VODs (this page, another tab, the auto checker).
  const ledger = useLedger();
  const listedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const load of Object.values(loads)) {
      if (load.status !== "loaded") continue;
      for (const vod of load.data.vods) ids.add(vod.video_id);
    }
    return ids;
  }, [loads]);
  const localJobs = useMemo(() => {
    const merged: Record<string, string> = {};
    for (const [videoId, entry] of Object.entries(ledger)) {
      // A VOD this page is still queuing takes its job when the batch ends, with the rest.
      if (entry.job_id && listedIds.has(videoId) && !starting.has(videoId)) {
        merged[videoId] = entry.job_id;
      }
    }
    return { ...merged, ...pageJobs };
  }, [ledger, listedIds, pageJobs, starting]);

  const jobIds = useMemo(() => {
    const ids = new Set(Object.values(localJobs));
    for (const load of Object.values(loads)) {
      if (load.status !== "loaded") continue;
      for (const vod of load.data.vods) {
        if (vod.active_job_id) ids.add(vod.active_job_id);
        // Checked once, for the clip counts.
        if (vod.last_job_id) ids.add(vod.last_job_id);
      }
    }
    return [...ids];
  }, [loads, localJobs]);
  const { jobs, remember } = useJobStatuses(jobIds);

  // Analyzed VODs the listing names no (existing) job for.
  const unnamed = useMemo(() => {
    const ids: string[] = [];
    for (const load of Object.values(loads)) {
      if (load.status !== "loaded") continue;
      for (const vod of load.data.vods) {
        if (
          vod.analyzed &&
          (!vod.last_job_id || jobs[vod.last_job_id] === MISSING_JOB)
        ) {
          ids.push(vod.video_id);
        }
      }
    }
    return ids;
  }, [loads, jobs]);
  const finished = useFinishedJobs(unnamed);

  const states = useMemo(() => {
    const byChannel: Record<string, ChannelState> = {};
    for (const { login } of channels) {
      byChannel[login] = channelState(
        loads[login],
        localJobs,
        jobs,
        finished,
        starting,
      );
    }
    return byChannel;
  }, [channels, loads, localJobs, jobs, finished, starting]);

  // Missing Twitch keys stop only the Twitch channels: one notice stands in for them, and the
  // YouTube channels stay on the page.
  const credentialsError =
    selected && isYouTubeChannel(selected)
      ? undefined
      : Object.values(loads).find(
          (load): load is { status: "error"; error: ChannelLoadError } =>
            load.status === "error" && load.error.kind === "no_credentials",
        )?.error;
  const listed = selectedChannel
    ? credentialsError
      ? []
      : [selectedChannel]
    : credentialsError
      ? channels.filter(({ login }) => isYouTubeChannel(login))
      : channels;

  // The tiles on screen per channel: one channel's whole listing, or two rows' worth in "All".
  // (Cheap, so worked out on each render; the VODs go on to the queue requests.)
  const rowCount = useRowVodCount();
  const shown: Record<string, ShownVod[]> = {};
  for (const { login } of listed) {
    const vods = states[login]?.vods ?? [];
    shown[login] = selected ? vods : vods.slice(0, rowCount);
  }
  const visible = Object.values(shown).flat();
  // The VOD IDs on screen per channel ("login=id,id|login=id"), for the "New" marks below.
  const shownKey = Object.entries(shown)
    .map(
      ([login, vods]) =>
        `${login}=${vods.map(({ vod }) => vod.video_id).join(",")}`,
    )
    .join("|");

  // The selected VODs that are on screen and can still be queued, in display order, by channel.
  const chosen: Array<{ login: string; vod: ChannelVod }> = [];
  const chosenIds = new Set<string>();
  for (const [login, vods] of Object.entries(shown)) {
    for (const { vod, state } of vods) {
      if (chosenIds.has(vod.video_id)) continue;
      chosenIds.add(vod.video_id);
      if (selectedIds.has(vod.video_id) && isSelectable(state)) {
        chosen.push({ login, vod });
      }
    }
  }
  const anySelectable = visible.some(({ state }) => isSelectable(state));

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setQueueError(null);
  }, [setSelectMode, setSelectedIds, setQueueError]);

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

  /**
   * Queue VODs (grouped by channel) one after another with the default profile. Their tiles say
   * "Starting" until the batch is sent, then show their jobs, all at once so the status poll
   * restarts once. Returns the VODs that couldn't be queued and why.
   */
  async function queue(
    groups: ReadonlyArray<{ login: string; vods: readonly ChannelVod[] }>,
    onProgress?: (login: string, done: number) => void,
  ): Promise<{ failed: Set<string>; message: string | null }> {
    const ids = groups.flatMap(({ vods }) => vods.map((vod) => vod.video_id));
    setStarting((previous) => new Set([...previous, ...ids]));
    setQueueNotice(null);
    const client = getApiClient();
    const profile = await loadDefaultOptions(client);
    const failed = new Set<string>();
    const dropped = new Set(profile.dropped);
    const created: Job[] = [];
    const queued: Record<string, string> = {};
    let message: string | null = null;
    for (const { login, vods } of groups) {
      let done = 0;
      const outcome = await queueVods(vods, {
        client,
        channel: login,
        by: "manual",
        profile,
        onQueued: () => {
          done += 1;
          onProgress?.(login, done);
        },
      });
      created.push(...outcome.created);
      Object.assign(queued, outcome.queued);
      for (const id of outcome.failed) failed.add(id);
      for (const field of outcome.dropped) dropped.add(field);
      message = outcome.serverMessage ?? message;
    }
    for (const job of created) remember(tileJobFrom(job));
    if (created.length > 0)
      setPageJobs((previous) => ({ ...previous, ...queued }));
    setStarting((previous) => {
      const next = new Set(previous);
      for (const id of ids) next.delete(id);
      return next;
    });
    setQueueNotice(droppedOptionsNotice([...dropped]));
    return { failed, message };
  }

  function failureText(ids: ReadonlySet<string>, message: string | null) {
    const youtube = [...ids].some(isYouTubeVideoId);
    return `Couldn't queue ${youtube ? plural(ids.size, "video", "videos") : plural(ids.size, "VOD", "VODs")}. ${
      message ?? SERVER_UNREACHABLE_MESSAGE
    }`;
  }

  async function processOne(login: string, vod: ChannelVod) {
    const { failed, message } = await queue([{ login, vods: [vod] }]);
    if (failed.size > 0) {
      toast.show(failureText(failed, message), { tone: "failed" });
    }
  }

  async function processAll(login: string) {
    // A copy: the batch is sent from it after this render's lists may have changed.
    const vods = [...(states[login]?.processable ?? [])];
    if (vods.length === 0 || processing[login]) return;
    setProcessing((previous) => ({
      ...previous,
      [login]: { done: 0, total: vods.length },
    }));
    const { failed, message } = await queue([{ login, vods }], (_, done) =>
      setProcessing((previous) =>
        previous[login]
          ? { ...previous, [login]: { ...previous[login], done } }
          : previous,
      ),
    );
    setProcessing((previous) => {
      const next = { ...previous };
      delete next[login];
      return next;
    });
    if (failed.size > 0) {
      toast.show(failureText(failed, message), { tone: "failed" });
    }
  }

  async function analyzeChosen() {
    if (chosen.length === 0 || queuing) return;
    setQueuing(true);
    setQueueError(null);
    const groups: Array<{ login: string; vods: ChannelVod[] }> = [];
    for (const { login, vod } of chosen) {
      const group = groups.find((entry) => entry.login === login);
      if (group) group.vods.push(vod);
      else groups.push({ login, vods: [vod] });
    }
    const { failed, message } = await queue(groups);
    setQueuing(false);
    if (failed.size === 0) {
      exitSelectMode();
      return;
    }
    setSelectedIds(failed);
    setQueueError(`${failureText(failed, message)} They're still selected.`);
  }

  const newCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const login of logins) counts[login] = states[login]?.fresh ?? 0;
    return counts;
  }, [logins, states]);

  // In "All", one notice for the page when no channel could be listed for the same reason (the
  // server is down). Twitch and YouTube failing each on their own stay on their channels.
  const listingErrors = channels.map(({ login }) => loads[login]);
  const allListingsFailed =
    !selectedChannel &&
    listingErrors.length > 0 &&
    listingErrors.every(
      (load, _, [first]) =>
        load?.status === "error" &&
        load.error.kind === "unavailable" &&
        first?.status === "error" &&
        load.error.message === first.error.message,
    );
  const pageError =
    allListingsFailed && listingErrors[0]?.status === "error"
      ? listingErrors[0].error
      : undefined;

  // The VODs on screen count as seen for the next visit's "New" marks (not the rest of the
  // listing, which a row doesn't show).
  const tilesOnScreen = mounted && !orphanParam;
  useEffect(() => {
    if (!tilesOnScreen || !shownKey) return;
    for (const part of shownKey.split("|")) {
      const [login, ids] = part.split("=");
      if (ids) markVodsSeen(login, ids.split(","));
    }
  }, [tilesOnScreen, shownKey]);

  if (!mounted) return <PageSkeleton />;

  if (channels.length === 0 || orphanParam) {
    return (
      <div className="flex flex-1 flex-col gap-6">
        <h1 className="sr-only">Channels</h1>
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
        <TrackHero
          key={`${orphanParam ?? ""}:${arrived?.id ?? 0}`}
          initialValue={orphanParam ? channelText(orphanParam) : ""}
          autoSubmit={autoTrack}
          compact={channels.length > 0}
          onTracked={handleTracked}
        />
      </div>
    );
  }

  function sectionProps(channel: TrackedChannel): ChannelSectionProps {
    const state = states[channel.login];
    return {
      channel,
      load: loads[channel.login],
      state,
      vods: shown[channel.login] ?? [],
      rowCount,
      selectMode,
      selectedIds,
      starting,
      profileName,
      progress: processing[channel.login] ?? null,
      onSelectedChange: setVodSelected,
      onProcess: (vod) => void processOne(channel.login, vod),
      onProcessAll: () => void processAll(channel.login),
      onAutoChange: (on, newest) => setAutoProcess(channel.login, on, newest),
      onRetry: () => reload(channel.login),
      onUntrack: () => handleUntrack(channel),
    };
  }

  return (
    <div className="flex flex-col gap-6 sm:gap-8">
      {!selectedChannel && <h1 className="sr-only">Channels</h1>}
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <TrackedChannelsBar
            channels={channels}
            selected={selected}
            allSelected={selected === null}
            newCounts={newCounts}
            onUntrack={handleUntrack}
            onTracked={handleTracked}
          />
        </div>
        <div className="flex shrink-0 items-center gap-1 pt-6">
          <IconButton
            label="Refresh"
            onClick={() => reload(selected ?? undefined)}
          >
            <RefreshIcon />
          </IconButton>
          <IconButton
            label={selectMode ? "Cancel" : "Select"}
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
            {selectMode ? <CloseIcon /> : <CheckCircleIcon />}
          </IconButton>
        </div>
      </div>
      {queueNotice && (
        <p role="status" className="-mt-3 text-sm text-ink-tertiary">
          {queueNotice}
        </p>
      )}

      {credentialsError && (
        <CredentialsMissing
          error={credentialsError}
          onRetry={() =>
            logins
              .filter((login) => !isYouTubeChannel(login))
              .forEach((login) => reload(login))
          }
        />
      )}
      {pageError ? (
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
      ) : (
        listed.length > 0 && (
          <div className="flex flex-col gap-12">
            {listed.map((channel) =>
              selectedChannel ? (
                <ChannelPage key={channel.login} {...sectionProps(channel)} />
              ) : (
                <ChannelRow key={channel.login} {...sectionProps(channel)} />
              ),
            )}
          </div>
        )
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
  state: ChannelState | undefined;
  /** The tiles to show. */
  vods: ShownVod[];
  /** How many tiles a row of "All" shows (its loading placeholders too). */
  rowCount: number;
  selectMode: boolean;
  selectedIds: ReadonlySet<string>;
  starting: ReadonlySet<string>;
  profileName: string | null;
  progress: ProcessAllProgress | null;
  onSelectedChange: (videoId: string, selected: boolean) => void;
  onProcess: (vod: ChannelVod) => void;
  onProcessAll: () => void;
  onAutoChange: (on: boolean, newestCreatedAt: string | null) => void;
  onRetry: () => void;
  onUntrack: () => void;
}

function tiles(
  {
    vods,
    selectMode,
    selectedIds,
    starting,
    profileName,
    onSelectedChange,
    onProcess,
  }: ChannelSectionProps,
  itemClass: (index: number) => string,
) {
  return vods.map(({ vod, state, isNew }, index) => (
    <li key={vod.video_id} className={itemClass(index)}>
      <VodTile
        vod={vod}
        state={state}
        isNew={isNew}
        selectMode={selectMode}
        selected={selectedIds.has(vod.video_id)}
        onSelectedChange={(on) => onSelectedChange(vod.video_id, on)}
        onProcess={() => onProcess(vod)}
        starting={starting.has(vod.video_id)}
        profileName={profileName}
      />
    </li>
  ));
}

function TileSkeletons({
  count,
  itemClass,
}: {
  count: number;
  itemClass: (index: number) => string;
}) {
  return Array.from({ length: count }, (_, index) => (
    <li
      key={index}
      aria-hidden="true"
      className={`flex flex-col gap-2 ${itemClass(index)}`}
    >
      <Skeleton className="aspect-video w-full rounded-card" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-3 w-1/3" />
    </li>
  ));
}

function header(
  props: ChannelSectionProps,
  variant: "page" | "row",
  headingId: string,
  actions?: ReactNode,
) {
  const { channel, load, state, progress, profileName } = props;
  return (
    <ChannelHeader
      channel={channel}
      variant={variant}
      headingId={headingId}
      counts={state?.counts ?? EMPTY_COUNTS}
      fresh={state?.fresh ?? 0}
      processable={state?.processable.length ?? 0}
      progress={progress}
      profileName={profileName}
      listed={load?.status === "loaded"}
      newestCreatedAt={state?.newestCreatedAt ?? null}
      vodCount={state?.vods.length ?? 0}
      onProcessAll={props.onProcessAll}
      onAutoChange={props.onAutoChange}
      actions={actions}
    />
  );
}

/** "All": one channel's header and its newest VODs in two rows (a swipe row on a phone). */
function ChannelRow(props: ChannelSectionProps) {
  const { channel, load, vods, rowCount, onRetry, onUntrack } = props;
  const headingId = useId();
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLUListElement>();
  return (
    <section
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-5"
    >
      {header(props, "row", headingId)}

      {load === undefined || load.status === "loading" ? (
        <ul
          role="list"
          aria-busy="true"
          aria-label={`Loading ${channel.display_name}`}
          className={ROW}
        >
          <TileSkeletons count={rowCount} itemClass={() => ROW_ITEM} />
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
          {isYouTubeChannel(channel.login)
            ? "No videos or past streams yet."
            : "No past broadcasts yet."}
        </p>
      ) : (
        <ul
          ref={fadeTarget}
          role="list"
          aria-label={`${channel.display_name}'s newest ${isYouTubeChannel(channel.login) ? "videos" : "VODs"}`}
          style={fadeStyle}
          className={ROW}
        >
          {tiles(props, () => ROW_ITEM)}
        </ul>
      )}
    </section>
  );
}

/** A row that couldn't load: the reason and a way out, on the page itself. */
function RowMessage({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1">
      <AlertCircleIcon className="size-4 text-status-failed" />
      <p className="text-sm text-ink-primary">{text}</p>
      {action}
    </div>
  );
}

/** One channel: its header and the full grid of its recent VODs, newest first. */
function ChannelPage(props: ChannelSectionProps) {
  const { channel, load, vods, onRetry, onUntrack } = props;
  const headingId = useId();
  const youtube = isYouTubeChannel(channel.login);
  const site = (
    <IconLink
      href={
        youtube
          ? `https://www.${channelText(channel.login)}/videos`
          : `https://www.twitch.tv/${channel.login}/videos`
      }
      target="_blank"
      rel="noopener noreferrer"
      label={youtube ? "Open on YouTube" : "Open on Twitch"}
    >
      <ExternalLinkIcon />
    </IconLink>
  );

  let body: ReactNode;
  if (load === undefined || load.status === "loading") {
    body = (
      <ul
        role="list"
        aria-busy="true"
        aria-label={`Loading ${channel.display_name}`}
        className={GRID}
      >
        <TileSkeletons count={12} itemClass={() => ""} />
      </ul>
    );
  } else if (load.status === "error") {
    body =
      load.error.kind === "not_found" ? (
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
  } else if (vods.length === 0) {
    body = (
      <EmptyState
        icon={<FilmIcon />}
        title={`${channel.display_name} has no ${youtube ? "videos or past streams" : "past broadcasts"} yet.`}
      />
    );
  } else {
    body = (
      <ul
        role="list"
        aria-label={`${channel.display_name}'s ${youtube ? "videos" : "VODs"}`}
        className={GRID}
      >
        {tiles(props, () => "min-w-0")}
      </ul>
    );
  }

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-6">
      {header(props, "page", headingId, site)}
      {body}
    </section>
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
        <TileSkeletons count={8} itemClass={() => ""} />
      </ul>
    </div>
  );
}
