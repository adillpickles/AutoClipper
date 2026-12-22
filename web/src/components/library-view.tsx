"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ChannelSection } from "@/components/library/channel-section";
import { GALLERY_GRID } from "@/components/library/grids";
import {
  DeleteJobDialog,
  JobDetailsDialog,
  ReanalyzeDialog,
  deleteUnitLabel,
  type DeleteRequest,
} from "@/components/library/job-dialogs";
import {
  JobRow,
  JobTile,
  jobElementId,
  type JobActions,
  type JobSelection,
} from "@/components/library/job-items";
import {
  readLibraryLayout,
  saveLibraryLayout,
  useHydrated,
} from "@/components/library/layout-store";
import { LibrarySkeleton } from "@/components/library/library-skeleton";
import {
  LibraryToolbar,
  type ToolbarChannel,
} from "@/components/library/library-toolbar";
import { LibrarySelectionBar } from "@/components/library/selection-bar";
import { Button, ButtonLink } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { LibraryIcon, SearchIcon } from "@/components/ui/icons";
import { Notice } from "@/components/ui/notice";
import { useToast } from "@/components/ui/toast";
import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
  requestErrorMessage,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import { onJobsChanged } from "@/lib/api/events";
import type { JobChannel, JobSummary, State } from "@/lib/api/types";
import {
  analysesLabel,
  channelGroups,
  channelName,
  deleteJobs,
  libraryRowKey,
  isDeletable,
  isJobOrRenderActive,
  jobDisplayTitle,
  jobHref,
  libraryUrl,
  loadAllJobs,
  loadChannels,
  loadPages,
  loadStatusCounts,
  matchesChannel,
  matchesQuery,
  NO_CHANNEL,
  PAGE_SIZE,
  parseStateFilter,
  UNKNOWN_CHANNEL_NAME,
  vodsLabel,
  type JobPage,
  type LibraryLayout,
  type StateFilter,
  type StatusCounts,
} from "@/lib/library";
import {
  FIRST_BACKOFF_MS,
  MAX_BACKOFF_MS,
  schedulePoll as pollAfter,
} from "@/lib/poll";
import { blockInSample } from "@/lib/sample-mode";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

// Progress polls back off on network errors (2, 4, 8 s, then every 10 s) and say so after about
// a minute (§ 9.1).
const GIVE_UP_AFTER_MS = 60_000;
/** How long after typing the search runs. */
const SEARCH_DELAY_MS = 250;
/** How long a `?highlight=` tile keeps its outline. */
const HIGHLIGHT_MS = 2400;
/** Where focus goes after a delete when no tile is left next to the deleted one. */
const FOCUS_SEARCH = "search";

type LoadView =
  { kind: "loading" } | { kind: "loaded" } | { kind: "error"; message: string };

/** What the list shows. Every change makes a new `generation`; older answers are dropped. */
interface ListRequest {
  query: string;
  filter: StateFilter;
  /**
   * The `?channel=` value the jobs are narrowed to: a login, a broadcaster ID, a YouTube
   * channel's `yt:` key or `none`. The server filters by it (§ 3.7, #283).
   */
  channel: string | null;
  /** By channel: the channel list with each channel's newest analyses (§ 3.7a), not pages. */
  byChannel: boolean;
  generation: number;
  count: number;
}

/** The loaded analyses; By channel also has its channels, whose rows are among `items`. */
type JobList = JobPage & { generation: number; channels: JobChannel[] | null };

/** The server's filters for a request (§ 3.7). */
function listParams(request: ListRequest) {
  return {
    q: request.query || undefined,
    state: request.filter === "all" ? undefined : request.filter,
    channel: request.channel ?? undefined,
  };
}

/**
 * What a request shows: the first `count` matching analyses, or By channel, every channel
 * with its newest analyses (all of them in `items`, for polls and dialogs).
 */
async function fetchList(
  request: ListRequest,
  count: number,
): Promise<JobPage & { channels: JobChannel[] | null }> {
  if (!request.byChannel) {
    return { ...(await loadPages(listParams(request), count)), channels: null };
  }
  const { q, state } = listParams(request);
  const response = await loadChannels(q ?? "", state);
  return {
    items: response.items.flatMap((channel) => channel.jobs),
    total: response.total,
    nextCursor: null,
    channels: response.items,
  };
}

/**
 * Whether a job still belongs in the page it was loaded into. The server put `loaded` (the job
 * as loaded) in the channel, which can also be by its ID or an older login (§ 3.7), so the
 * job stays in it while its channel fields are unchanged.
 */
function stillMatches(
  job: JobSummary,
  request: ListRequest,
  loaded?: JobSummary,
): boolean {
  if (request.filter !== "all" && job.state !== request.filter) return false;
  if (
    request.channel !== null &&
    !matchesChannel(job, request.channel) &&
    !(
      loaded &&
      loaded.broadcaster_id === job.broadcaster_id &&
      loaded.broadcaster_login === job.broadcaster_login
    )
  ) {
    return false;
  }
  return matchesQuery(job, request.query);
}

/** `next` with the loaded job itself for each job that didn't change, so its tile isn't redrawn. */
function keepUnchanged(
  loaded: readonly JobSummary[],
  next: JobSummary[],
): JobSummary[] {
  const before = new Map(loaded.map((job) => [job.job_id, job]));
  return next.map((job) => {
    const old = before.get(job.job_id);
    return old && JSON.stringify(old) === JSON.stringify(job) ? old : job;
  });
}

function moveCount(
  counts: StatusCounts | null,
  from: State | null,
  to: State | null,
): StatusCounts | null {
  if (!counts) return counts;
  const next = { ...counts };
  if (from) {
    next[from] = Math.max(0, next[from] - 1);
    if (!to) next.all = Math.max(0, next.all - 1);
  }
  if (to) {
    next[to] += 1;
    if (!from) next.all += 1;
  }
  return next;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError ? error.error.message : fallback;
}

/** Whether every analysis of the view is loaded (no more pages, every channel's row whole). */
function isWhole(list: JobList): boolean {
  return list.channels
    ? list.items.length === list.total
    : list.nextCursor === null;
}

/** The channels without the deleted analyses, and without channels that had only those. */
function withoutJobs(
  channels: readonly JobChannel[],
  removed: ReadonlySet<string>,
): JobChannel[] {
  return channels.flatMap((channel) => {
    const jobs = channel.jobs.filter((job) => !removed.has(job.job_id));
    const gone = channel.jobs.length - jobs.length;
    if (gone === 0) return [channel];
    const vodCount = channel.vod_count - gone;
    return vodCount > 0 ? [{ ...channel, jobs, vod_count: vodCount }] : [];
  });
}

/** A delete confirmation for `jobs`, worded for what the server deletes (`wholeRows`). */
function deletionOf(
  jobs: JobSummary[],
  wholeRows: boolean | null,
  { all = false, skipped = 0 }: { all?: boolean; skipped?: number } = {},
): DeleteRequest {
  return {
    jobs,
    all,
    skipped,
    wholeRows,
    deleteExports: false,
    pending: false,
    error: null,
    report: null,
  };
}

/** Why nothing shows, in plain words: the search, else the status filter or the channel. */
function noMatchDescription(query: string, filter: StateFilter): string {
  if (query !== "") return `Nothing matches “${query}”.`;
  switch (filter) {
    case "failed":
      return "No analysis has failed.";
    case "queued":
      return "Nothing is waiting in line.";
    case "running":
      return "Nothing is running right now.";
    case "done":
      return "No analysis has finished yet.";
    default:
      return "Nothing from this channel yet.";
  }
}

/** Put the filter and channel in the URL (dropping `?highlight=`). */
function writeUrl(filter: StateFilter, channel: string | null) {
  // Next.js keeps useSearchParams in step with history.replaceState, without a navigation.
  window.history.replaceState(null, "", libraryUrl({ state: filter, channel }));
}

/** Set or clear the channel in the current URL, keeping every other query param. */
function writeChannelUrl(channel: string | null) {
  const url = new URL(window.location.href);
  if (channel === null) url.searchParams.delete("channel");
  else url.searchParams.set("channel", channel);
  window.history.replaceState(null, "", url);
}

/**
 * The name and avatar of the channel a `?channel=` value names: from its loaded analyses, else
 * from the last channel list (By channel), else the value itself.
 */
function channelLabel(
  items: readonly JobSummary[],
  known: readonly JobChannel[],
  channel: string,
): ToolbarChannel {
  if (channel === NO_CHANNEL) {
    return { name: UNKNOWN_CHANNEL_NAME, avatarUrl: null, unknown: true };
  }
  const job = items.find((item) => matchesChannel(item, channel));
  if (job) {
    return { name: channelName(job), avatarUrl: job.profile_image_url ?? null };
  }
  const listed = known.find((item) => item.channel === channel);
  return listed
    ? {
        name:
          listed.broadcaster_display_name ||
          listed.broadcaster_login ||
          channel,
        avatarUrl: listed.profile_image_url,
      }
    : { name: channel, avatarUrl: null };
}

/**
 * The Library (§ 3.7): every analysis as a gallery of big thumbnails (default), rows across the
 * page, or one section per channel, with search, status filters and live progress on running
 * jobs. Every tile and row opens its job's page (the results, or the progress while it runs);
 * a channel's name opens that channel's page.
 *
 * Analyses are deleted one at a time from their tile or row, or several at once in select mode,
 * where "Clear all" deletes every analysis of the current view that can go (§ 3.8), after a
 * confirmation that says how many and what goes.
 *
 * The status filter and channel live in the URL (`?state=running&channel=<login>`, so the
 * sidebar's "2 running" link and the Channels page's links work), the view in localStorage.
 * `?highlight=<job_id>` outlines a job and scrolls to it. Loaded jobs poll `POST /jobs/status`
 * in one batch while anything in them is queued, running or rendering, and the list refreshes
 * whenever the app creates, re-analyzes or deletes a job.
 */
export function LibraryView() {
  const router = useRouter();
  const toast = useToast();
  const searchParams = useSearchParams();
  const urlFilter = parseStateFilter(searchParams.get("state"));
  const urlChannel = searchParams.get("channel") || null;
  const urlHighlight = searchParams.get("highlight") || null;
  const hydrated = useHydrated();
  const reducedMotion = usePrefersReducedMotion();

  const [initial] = useState(() => {
    const saved = readLibraryLayout();
    // A channel or a job to highlight needs jobs on screen, not channel cards.
    const layout: LibraryLayout =
      saved === "channels" && (urlChannel || urlHighlight) ? "gallery" : saved;
    const request: ListRequest = {
      query: "",
      filter: urlFilter,
      channel: urlChannel,
      byChannel: layout === "channels",
      generation: 0,
      count: PAGE_SIZE,
    };
    return { layout, request };
  });
  const [layout, setLayout] = useState<LibraryLayout>(initial.layout);
  const [request, setRequest] = useState<ListRequest>(initial.request);
  const [searchInput, setSearchInput] = useState("");
  const [view, setView] = useState<LoadView>({ kind: "loading" });
  const [list, setList] = useState<JobList>({
    items: [],
    total: 0,
    nextCursor: null,
    channels: null,
    generation: -1,
  });
  const { items, total, nextCursor } = list;
  // The channels By channel last listed, to name a channel picked from them.
  const [knownChannels, setKnownChannels] = useState<readonly JobChannel[]>([]);
  const [counts, setCounts] = useState<StatusCounts | null>(null);
  const [countsNonce, setCountsNonce] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [pollOffline, setPollOffline] = useState(false);
  const [pollAttempt, setPollAttempt] = useState(0);
  const [highlight, setHighlight] = useState<string | null>(urlHighlight);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [staleHighlight, setStaleHighlight] = useState(0);
  const [details, setDetails] = useState<JobSummary | null>(null);
  const [reanalyzing, setReanalyzing] = useState<JobSummary | null>(null);
  const [deletion, setDeletion] = useState<DeleteRequest | null>(null);
  // Select mode: checkboxes on the analyses, the selection by job ID.
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlyMap<string, JobSummary>>(
    () => new Map(),
  );
  // "Select all" ran and nothing was unticked since (the view may hold more than is loaded).
  const [selectedAll, setSelectedAll] = useState(false);
  // Loading the whole view to select or clear all of it.
  const [selectBusy, setSelectBusy] = useState(false);
  // Whether the server deletes a VOD's whole Library row: null until a delete's answer says
  // (`deleted_job_ids`, § 3.8); until then the dialogs use words true of either kind.
  const [wholeRows, setWholeRows] = useState<boolean | null>(null);
  // After a delete that may reveal older analyses: the deleted rows, looked for once the list
  // loaded after it arrives.
  const revealCheck = useRef<{
    keys: ReadonlySet<string>;
    generation: number;
  } | null>(null);

  const requestRef = useRef(request);
  const listRef = useRef(list);
  const listRevision = useRef(0);
  const layoutRef = useRef(layout);
  // The list view to go back to from By channel.
  const lastJobLayout = useRef<LibraryLayout>(
    initial.layout === "channels" ? "gallery" : initial.layout,
  );
  // Job changes this page makes itself; it refreshes on its own terms for those.
  const mutating = useRef(0);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  // Where focus goes once a delete has left the screen: a job's tile, or the search field.
  const focusAfter = useRef<string | null>(null);

  const commitList = useCallback(
    (
      next: JobPage & { channels?: JobChannel[] | null },
      generation: number,
      membershipChanged = true,
    ) => {
      if (membershipChanged) listRevision.current += 1;
      listRef.current = {
        channels: null,
        ...next,
        items: keepUnchanged(listRef.current.items, next.items),
        generation,
      };
      setList(listRef.current);
      if (next.channels) setKnownChannels(next.channels);
    },
    [],
  );

  /**
   * Start a new request. It loads behind a skeleton when what's on screen won't fit the answer
   * (By channel and the lists of analyses look different); otherwise what's shown dims until
   * the answer comes.
   */
  const reload = useCallback(
    (
      changes: Partial<Omit<ListRequest, "generation">> = {},
      { skeleton = false } = {},
    ) => {
      const current = requestRef.current;
      const next: ListRequest = {
        ...current,
        count: PAGE_SIZE,
        ...changes,
        generation: current.generation + 1,
      };
      setLoadingMore(false);
      setLoadMoreError(null);
      setPollOffline(false);
      // A selection belongs to the view it was made in.
      if (
        next.query !== current.query ||
        next.filter !== current.filter ||
        next.channel !== current.channel
      ) {
        setSelected(new Map());
        setSelectedAll(false);
      }
      requestRef.current = next;
      setRequest(next);
      if (skeleton || next.byChannel !== current.byChannel) {
        setView({ kind: "loading" });
      }
    },
    [],
  );

  /** Reload what's shown without a skeleton, keeping as many rows as are loaded. */
  const refresh = useCallback(() => {
    reload({ count: Math.max(PAGE_SIZE, listRef.current.items.length) });
    setCountsNonce((n) => n + 1);
  }, [reload]);

  const changeLayout = useCallback(
    (
      next: LibraryLayout,
      channel = requestRef.current.channel,
      syncUrl = true,
    ) => {
      layoutRef.current = next;
      setLayout(next);
      saveLibraryLayout(next);
      if (next !== "channels") lastJobLayout.current = next;
      const byChannel = next === "channels";
      const nextChannel = byChannel ? null : channel;
      const current = requestRef.current;
      if (byChannel !== current.byChannel || nextChannel !== current.channel) {
        // URL-driven switches (Back/Forward) must not rewrite the history entry; only a
        // layout the user picks keeps the URL in step, touching nothing but the channel.
        if (syncUrl && nextChannel !== current.channel) {
          writeChannelUrl(nextChannel);
        }
        reload({ channel: nextChannel, byChannel });
      }
    },
    [reload],
  );

  // The URL changed from outside (the sidebar's "2 running" link, back/forward): follow it.
  useEffect(() => {
    const current = requestRef.current;
    if (current.filter === urlFilter && current.channel === urlChannel) return;
    if (urlChannel && layoutRef.current === "channels") {
      changeLayout(lastJobLayout.current, urlChannel, false);
    }
    reload({
      filter: urlFilter,
      channel: urlChannel,
      byChannel: layoutRef.current === "channels",
    });
  }, [urlFilter, urlChannel, reload, changeLayout]);

  // A new `?highlight=` (a job just created elsewhere): find it, showing jobs if By channel
  // is on. One that arrives after the page loaded is looked for in a list loaded after it
  // (the generation it's looked for from), so a job made meanwhile isn't given up on.
  const [seenHighlight, setSeenHighlight] = useState(urlHighlight);
  const [highlightFrom, setHighlightFrom] = useState(0);
  if (urlHighlight !== seenHighlight) {
    setSeenHighlight(urlHighlight);
    if (urlHighlight) {
      setHighlight(urlHighlight);
      setHighlightFrom(request.generation + 1);
    }
  }
  useEffect(() => {
    if (urlHighlight && layoutRef.current === "channels") {
      changeLayout(lastJobLayout.current);
    }
  }, [urlHighlight, changeLayout]);
  const reloadedFor = useRef(0);
  useEffect(() => {
    if (highlightFrom <= reloadedFor.current) return;
    reloadedFor.current = highlightFrom;
    refresh();
  }, [highlightFrom, refresh]);

  // Search follows the text after a short pause.
  useEffect(() => {
    const query = searchInput.trim();
    if (query === requestRef.current.query) return;
    const timer = setTimeout(() => reload({ query }), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [searchInput, reload]);

  // Load the list: a page of analyses (narrowed by the server), or By channel's channels.
  useEffect(() => {
    if (!hydrated || listRef.current.generation === request.generation) return;
    let cancelled = false;
    const { generation } = request;
    const fresh = () =>
      !cancelled && requestRef.current.generation === generation;
    const load = fetchList(request, request.count).then((page) => {
      if (!fresh()) return;
      commitList(page, generation);
      setView({ kind: "loaded" });
    });
    load.catch((error: unknown) => {
      if (!fresh()) return;
      setView({
        kind: "error",
        message: requestErrorMessage(error),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [hydrated, request, commitList]);

  // The chips' counts: one small request per state, for the search and channel shown.
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    loadStatusCounts(request.query, request.channel).then(
      (next) => {
        if (!cancelled) setCounts(next);
      },
      () => {
        // The chips keep their last counts; the list reports a missing server.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hydrated, request.query, request.channel, countsNonce]);

  // Refresh when the app creates, re-analyzes or deletes a job elsewhere (the start page, the
  // results page); this page's own dialogs refresh where they act.
  useEffect(
    () =>
      onJobsChanged(() => {
        if (mutating.current === 0) refresh();
      }),
    [refresh],
  );

  // Next keeps this page mounted but hidden between visits (cacheComponents), and its effects
  // stop while it's hidden, so it misses job changes made elsewhere meanwhile. Load the list
  // again each time it shows again; and when it's hidden, leave select mode and close the
  // dialogs, so neither comes back stale.
  const shownBefore = useRef(false);
  useEffect(() => {
    if (shownBefore.current) refresh();
    shownBefore.current = true;
    return () => {
      setSelectMode(false);
      setSelected(new Map());
      setSelectedAll(false);
      setDetails(null);
      setReanalyzing(null);
      setDeletion(null);
    };
  }, [refresh]);

  // After a delete on a server that removes only the job asked for: once the list has loaded
  // again, say when an older analysis of a deleted VOD now stands in its place.
  useEffect(() => {
    const check = revealCheck.current;
    if (!check || list.generation < check.generation) return;
    revealCheck.current = null;
    const revealed = list.items.filter((job) =>
      check.keys.has(libraryRowKey(job)),
    );
    if (revealed.length === 1) {
      toast.show(
        `An older analysis of “${jobDisplayTitle(revealed[0])}” is now shown.`,
      );
    } else if (revealed.length > 1) {
      toast.show(
        `Older analyses of ${vodsLabel(revealed.length)} are now shown.`,
      );
    }
  }, [list, toast]);

  const settled = list.generation === request.generation;
  const hasActive =
    view.kind === "loaded" && settled && items.some(isJobOrRenderActive);

  useEffect(() => {
    if (!hasActive) return;
    let cancelled = false;
    let timer: (() => void) | undefined;
    let failingSince: number | null = null;
    let backoff = FIRST_BACKOFF_MS;
    const { generation } = request;

    function schedulePoll(delay = POLL_INTERVAL_MS, isBackoff = false) {
      timer = pollAfter(() => void pollOnce(), delay, { backoff: isBackoff });
    }

    async function pollOnce() {
      if (cancelled || requestRef.current.generation !== generation) return;
      const current = listRef.current;
      const ids = current.items
        .filter(isJobOrRenderActive)
        .map((job) => job.job_id);
      if (ids.length === 0) return;
      const revision = listRevision.current;
      function isStale() {
        if (cancelled || requestRef.current.generation !== generation)
          return true;
        if (listRevision.current === revision) return false;
        schedulePoll();
        return true;
      }

      try {
        const updates = await getApiClient().getJobStatuses(ids);
        if (isStale()) return;
        const replacedRow = updates.some((job) => job.library_row_job_id);
        const byId = new Map(updates.map((job) => [job.job_id, job]));

        const previous = new Map(
          current.items.map((job) => [job.job_id, job.state]),
        );
        const loaded = new Map(current.items.map((job) => [job.job_id, job]));
        const changedMembership =
          replacedRow ||
          updates.length !== ids.length ||
          updates.some(
            (job) => !stillMatches(job, request, loaded.get(job.job_id)),
          );
        if (changedMembership) {
          // A tracked job was replaced, disappeared or moved out of the filter.
          const page = await fetchList(
            request,
            Math.max(PAGE_SIZE, current.items.length),
          );
          if (isStale()) return;
          commitList(page, generation);
          setCountsNonce((n) => n + 1);
        } else {
          commitList(
            {
              ...current,
              items: current.items.map((job) => byId.get(job.job_id) ?? job),
            },
            generation,
            false,
          );
          const moved = updates.filter(
            (job) => previous.get(job.job_id) !== job.state,
          );
          if (moved.length > 0) {
            setCounts((value) =>
              moved.reduce(
                (next, job) =>
                  moveCount(next, previous.get(job.job_id) ?? null, job.state),
                value,
              ),
            );
          }
        }

        failingSince = null;
        backoff = FIRST_BACKOFF_MS;
        setPollOffline(false);
        schedulePoll();
      } catch {
        if (isStale()) return;
        failingSince ??= Date.now();
        if (Date.now() - failingSince > GIVE_UP_AFTER_MS) {
          setPollOffline(true);
          return;
        }
        schedulePoll(backoff, true);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }

    schedulePoll();
    return () => {
      cancelled = true;
      timer?.();
    };
  }, [hasActive, request, pollAttempt, commitList]);

  const handleLoadMore = useCallback(async () => {
    const { generation } = requestRef.current;
    const current = listRef.current;
    if (current.generation !== generation) return;
    if (requestRef.current.byChannel || !current.nextCursor) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    const params = listParams(requestRef.current);
    try {
      while (requestRef.current.generation === generation) {
        const loaded = listRef.current;
        if (!loaded.nextCursor) return;
        const revision = listRevision.current;
        const page = await getApiClient().listJobs({
          ...params,
          limit: PAGE_SIZE,
          before: loaded.nextCursor,
        });
        if (requestRef.current.generation !== generation) return;
        if (listRevision.current !== revision) continue;

        if (page.total !== loaded.total) {
          // A different tab changed the matching jobs. Replace the loaded prefix
          // as well so deleted rows disappear and new rows sort into place.
          const refreshed = await loadPages(
            params,
            loaded.items.length + PAGE_SIZE,
          );
          if (requestRef.current.generation !== generation) return;
          if (listRevision.current !== revision) continue;
          commitList(refreshed, generation);
          setCountsNonce((n) => n + 1);
        } else {
          commitList(
            {
              items: [...listRef.current.items, ...page.items],
              total: page.total,
              nextCursor: page.next_cursor,
            },
            generation,
          );
        }
        return;
      }
    } catch (error) {
      if (requestRef.current.generation !== generation) return;
      setLoadMoreError(
        errorMessage(
          error,
          `Couldn't load more analyses. ${SERVER_UNREACHABLE_MESSAGE}`,
        ),
      );
    } finally {
      if (requestRef.current.generation === generation) setLoadingMore(false);
    }
  }, [commitList]);

  const shownLayout = hydrated ? layout : "gallery";
  const shown = items;
  const hasMore = shownLayout !== "channels" && nextCursor !== null;

  // Infinite scroll: show more once "Load more" comes near the screen. A fresh observer per
  // batch reports at once if the button is still in view after the batch arrives.
  const canLoadMore =
    view.kind === "loaded" &&
    hasMore &&
    settled &&
    !loadingMore &&
    !loadMoreError;
  useEffect(() => {
    const target = loadMoreRef.current;
    if (
      !canLoadMore ||
      !target ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void handleLoadMore();
        }
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [canLoadMore, shown.length, handleLoadMore]);

  // Find a highlighted job once the list has answered (adjusted while rendering, so no effect
  // sets state) and outline it; or, when the list answered without it (deleted, or an old
  // link), stop looking and drop `?highlight=` from the URL (below), so the URL doesn't name a
  // job that isn't coming.
  const showsJobs = layout !== "channels" && view.kind === "loaded";
  if (highlight && showsJobs) {
    const position = items.findIndex((job) => job.job_id === highlight);
    if (position < 0) {
      if (settled && list.generation >= highlightFrom) {
        setHighlight(null);
        setStaleHighlight((n) => n + 1);
      }
    } else {
      setFlashId(highlight);
      setHighlight(null);
    }
  }

  useEffect(() => {
    if (staleHighlight === 0) return;
    if (new URLSearchParams(window.location.search).has("highlight")) {
      writeUrl(requestRef.current.filter, requestRef.current.channel);
    }
  }, [staleHighlight]);

  // An outlined job scrolls into view. When the outline ends, `?highlight=` leaves the URL too,
  // so a reload doesn't outline the job again. (Until then the URL still names the job that was
  // just created.)
  useEffect(() => {
    if (!flashId) return;
    document.getElementById(jobElementId(flashId))?.scrollIntoView?.({
      block: "center",
      behavior: reducedMotion ? "auto" : "smooth",
    });
    const timer = setTimeout(() => {
      setFlashId(null);
      if (new URLSearchParams(window.location.search).has("highlight")) {
        writeUrl(requestRef.current.filter, requestRef.current.channel);
      }
    }, HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [flashId, reducedMotion]);

  // After a delete, focus moves to the neighbouring tile, else to the search field, once the
  // list without it is on screen.
  useEffect(() => {
    const after = focusAfter.current;
    if (!after) return;
    focusAfter.current = null;
    const tile =
      after === FOCUS_SEARCH
        ? null
        : document.getElementById(jobElementId(after));
    const target =
      tile?.querySelector<HTMLElement>("[data-tile-open], [data-row-open]") ??
      searchRef.current ??
      document.getElementById("main-content");
    target?.focus();
  }, [list]);

  function changeFilter(filter: StateFilter) {
    writeUrl(filter, requestRef.current.channel);
    reload({ filter });
  }

  function selectChannel(channel: string) {
    writeUrl(requestRef.current.filter, channel);
    changeLayout(lastJobLayout.current, channel, false);
  }

  function clearChannel() {
    writeUrl(requestRef.current.filter, null);
    reload({ channel: null });
  }

  function clearFilters() {
    setSearchInput("");
    writeUrl("all", null);
    reload({ query: "", filter: "all", channel: null });
  }

  /**
   * Take deleted jobs off the screen at once, reloading when the deleted jobs reach past what's
   * loaded. By channel always reloads after, to fill the channels' rows again.
   */
  function removeJobs(removedJobs: readonly JobSummary[]) {
    const removed = new Set(removedJobs.map((job) => job.job_id));
    const current = listRef.current;
    const latest = requestRef.current;
    setSelected((value) => {
      if (![...value.keys()].some((id) => removed.has(id))) return value;
      return new Map([...value].filter(([id]) => !removed.has(id)));
    });

    const remaining = current.items.filter((item) => !removed.has(item.job_id));
    const removedHere = current.items.length - remaining.length;
    if (removedHere > 0) {
      const nextTotal = Math.max(
        remaining.length,
        current.total - removedJobs.length,
      );
      commitList(
        {
          items: remaining,
          total: nextTotal,
          nextCursor: nextTotal > remaining.length ? current.nextCursor : null,
          channels: current.channels
            ? withoutJobs(current.channels, removed)
            : null,
        },
        current.generation,
      );
      setCounts((value) =>
        current.items
          .filter((item) => removed.has(item.job_id))
          .reduce((next, job) => moveCount(next, job.state, null), value),
      );
    }

    if (
      latest.generation !== current.generation ||
      latest.byChannel ||
      (remaining.length === 0 && current.nextCursor) ||
      removedJobs.length > removedHere
    ) {
      reload({
        count: Math.max(
          PAGE_SIZE,
          current.generation === latest.generation
            ? remaining.length
            : latest.count,
        ),
      });
      setCountsNonce((n) => n + 1);
    }
  }

  async function confirmDelete() {
    if (!deletion || deletion.pending) return;
    const { jobs: targets, deleteExports, all } = deletion;
    const single = targets.length === 1;
    setDeletion({ ...deletion, pending: true, error: null, report: null });
    mutating.current += 1;
    try {
      const outcome = await deleteJobs(
        targets.map((job) => job.job_id),
        {
          deleteExports,
          fallback: single
            ? `Couldn't delete this analysis. ${SERVER_UNREACHABLE_MESSAGE}`
            : SERVER_UNREACHABLE_MESSAGE,
          errorMessage: (error) =>
            error instanceof ApiRequestError ? error.error.message : null,
        },
      );
      const gone = new Set(outcome.deleted);
      const deletedJobs = targets.filter((job) => gone.has(job.job_id));
      // The server's answers say what it deletes: whole rows, or only the job asked for.
      const answered = outcome.deleted.length > outcome.alreadyGone.length;
      const scope = answered ? !outcome.mayRevealOlder : deletion.wholeRows;
      if (answered) setWholeRows(scope);

      if (deletedJobs.length > 0) {
        // Focus goes to the next tile after one delete, else to the search field.
        const current = listRef.current;
        if (single) {
          const position = current.items.findIndex(
            (item) => item.job_id === deletedJobs[0].job_id,
          );
          if (position >= 0) {
            const neighbour =
              current.items[position + 1] ?? current.items[position - 1];
            focusAfter.current = neighbour?.job_id ?? FOCUS_SEARCH;
          }
        } else {
          focusAfter.current = FOCUS_SEARCH;
        }
        removeJobs(deletedJobs);
      }

      // Load the list again when it may be out of date: an older analysis of a VOD may now be
      // its row (a server that deletes only the job asked for), a job was already gone (another
      // tab), or some deletes failed. A whole-row delete leaves it right as it is.
      if (
        outcome.mayRevealOlder ||
        outcome.alreadyGone.length > 0 ||
        outcome.failed.length > 0
      ) {
        refresh();
        if (outcome.mayRevealOlder && deletedJobs.length > 0) {
          revealCheck.current = {
            keys: new Set(deletedJobs.map(libraryRowKey)),
            generation: requestRef.current.generation,
          };
        }
      }

      if (outcome.failed.length > 0) {
        const failedIds = new Set(outcome.failed.map((entry) => entry.jobId));
        const reasons = [
          ...new Set(outcome.failed.map((entry) => entry.message)),
        ];
        setDeletion((value) =>
          value
            ? {
                ...value,
                jobs: value.jobs.filter((job) => failedIds.has(job.job_id)),
                all: false,
                skipped: 0,
                wholeRows: scope,
                pending: false,
                error: single ? reasons[0] : null,
                report: single
                  ? null
                  : {
                      deleted: deletedJobs.length,
                      total: targets.length,
                      reasons,
                    },
              }
            : value,
        );
        return;
      }

      setDeletion(null);
      toast.show(
        single
          ? `Deleted “${jobDisplayTitle(targets[0])}”.`
          : `${all ? "Cleared" : "Deleted"} ${deleteUnitLabel(deletedJobs.length, scope)}.`,
        { tone: "done" },
      );
      // A delete made in select mode ends it (a tile's own trash isn't shown there).
      exitSelectMode();
    } finally {
      mutating.current -= 1;
    }
  }

  async function reanalyze(job: JobSummary) {
    mutating.current += 1;
    try {
      const { job: next } = await getApiClient().reanalyzeJob(job.job_id);
      setReanalyzing(null);
      // The library shows the new analysis when it's next seen; its progress opens now.
      refresh();
      router.push(jobHref(next));
    } finally {
      mutating.current -= 1;
    }
  }

  // Dialogs show the job as the latest poll has it (a render that finished unblocks Delete).
  const live = (job: JobSummary) =>
    items.find((item) => item.job_id === job.job_id) ?? job;

  function exitSelectMode() {
    setSelectMode(false);
    setSelected(new Map());
    setSelectedAll(false);
  }

  // Select all, Delete and Clear all act on the view on screen, so they wait until the list
  // has loaded for the current filter and search (a chip just picked, a search still typing).
  const searchPending = searchInput.trim() !== request.query;
  const viewReady = view.kind === "loaded" && settled && !searchPending;

  /**
   * Every analysis of the current view: the loaded ones, or, while more wait (more pages, or
   * channels with more than their row), the whole view loaded at once. Null while the list is
   * out of step with the view, when loading fails (a toast says so), or when the view changes
   * meanwhile.
   */
  async function wholeView(): Promise<JobSummary[] | null> {
    const latest = requestRef.current;
    const current = listRef.current;
    if (!viewReady || current.generation !== latest.generation) return null;
    if (isWhole(current)) return current.items;
    setSelectBusy(true);
    try {
      const all = await loadAllJobs(listParams(latest));
      return requestRef.current.generation === latest.generation ? all : null;
    } catch (error) {
      toast.show(requestErrorMessage(error), { tone: "failed" });
      return null;
    } finally {
      setSelectBusy(false);
    }
  }

  async function selectAll() {
    const pool = await wholeView();
    if (!pool) return;
    setSelected(
      new Map(pool.filter(isDeletable).map((job) => [job.job_id, job])),
    );
    setSelectedAll(true);
  }

  async function clearAll() {
    if (blockInSample("delete")) return;
    const pool = await wholeView();
    if (!pool) return;
    const deletable = pool.filter(isDeletable);
    if (deletable.length === 0) {
      toast.show(
        pool.length === 0
          ? "Nothing to clear here."
          : "Nothing to clear: everything here is still being analyzed or rendering.",
      );
      return;
    }
    setDeletion(
      deletionOf(deletable, wholeRows, {
        all: true,
        skipped: pool.length - deletable.length,
      }),
    );
  }

  function deleteSelected() {
    if (blockInSample("delete")) return;
    const chosen = [...selected.values()].map(live);
    const jobs = chosen.filter(isDeletable);
    if (jobs.length === 0) {
      toast.show(
        "Nothing to delete: the selection is still being analyzed or rendering.",
      );
      return;
    }
    // A selected job that started rendering since stays, and the dialog says so.
    setDeletion(
      deletionOf(jobs, wholeRows, { skipped: chosen.length - jobs.length }),
    );
  }

  // The tiles' actions and checkboxes keep their identity between renders, so a tile redraws
  // only when its own job or state changed.
  // Sample mode (#347): re-analyzing and deleting need a server; the note says so instead.
  const actions = useMemo<JobActions>(
    () => ({
      onDetails: setDetails,
      onReanalyze: (job) => {
        if (!blockInSample("reanalyze")) setReanalyzing(job);
      },
      onDelete: (job) => {
        if (!blockInSample("delete")) setDeletion(deletionOf([job], wholeRows));
      },
    }),
    [wholeRows],
  );
  const [ticked, unticked] = useMemo<[JobSelection, JobSelection]>(() => {
    const onChange = (job: JobSummary, checked: boolean) => {
      setSelected((value) => {
        const next = new Map(value);
        if (checked) next.set(job.job_id, job);
        else next.delete(job.job_id);
        return next;
      });
      if (!checked) setSelectedAll(false);
    };
    return [
      { checked: true, onChange },
      { checked: false, onChange },
    ];
  }, []);
  const selectionFor = (job: JobSummary): JobSelection | undefined => {
    if (!selectMode) return undefined;
    return selected.has(job.job_id) ? ticked : unticked;
  };

  // Escape leaves select mode, unless a dialog or a menu is taking it.
  const overlayOpen =
    details !== null || reanalyzing !== null || deletion !== null;
  useEffect(() => {
    if (!selectMode || overlayOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="menu"]')) return;
      setSelectMode(false);
      setSelected(new Map());
      setSelectedAll(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectMode, overlayOpen]);

  const hasFilters =
    request.query !== "" ||
    request.filter !== "all" ||
    request.channel !== null;
  const libraryEmpty =
    view.kind === "loaded" && settled && items.length === 0 && !hasFilters;
  const channels =
    shownLayout === "channels" && list.channels
      ? channelGroups(
          list.channels,
          new Map(items.map((job) => [job.job_id, job])),
        )
      : [];
  // Each tile names its channel, except where the channel is already named above it.
  const showChannel = request.channel === null;

  // Whether everything in view that can be deleted is selected.
  const deletableInView = items.filter(isDeletable);
  const allSelected =
    selected.size > 0 &&
    (selectedAll ||
      (isWhole(list) &&
        deletableInView.length > 0 &&
        deletableInView.every((job) => selected.has(job.job_id))));
  const canSelect = view.kind === "loaded" && !libraryEmpty;
  const selecting = selectMode && canSelect;

  let summary: string | null = null;
  if (view.kind === "loaded") {
    summary =
      shownLayout === "channels"
        ? `${channels.length} ${channels.length === 1 ? "channel" : "channels"} · ${analysesLabel(total)}`
        : analysesLabel(total);
  }

  return (
    <div className={`flex flex-col gap-6 ${selecting ? "pb-20" : ""}`}>
      <h1 className="sr-only">Library</h1>

      {!libraryEmpty && view.kind !== "error" && (
        <LibraryToolbar
          searchRef={searchRef}
          search={searchInput}
          onSearchChange={setSearchInput}
          filter={request.filter}
          counts={counts}
          onFilterChange={changeFilter}
          channel={
            request.channel
              ? channelLabel(items, knownChannels, request.channel)
              : null
          }
          onClearChannel={clearChannel}
          layout={shownLayout}
          onLayoutChange={(next) => changeLayout(next)}
          onRefresh={refresh}
          refreshing={view.kind === "loaded" && !settled}
          selectMode={selecting}
          onSelectModeChange={(on) =>
            on ? setSelectMode(true) : exitSelectMode()
          }
          summary={summary}
        />
      )}

      {pollOffline && (
        <Notice
          role="alert"
          tone="danger"
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setPollOffline(false);
                setPollAttempt((n) => n + 1);
              }}
            >
              Try again
            </Button>
          }
        >
          Couldn&apos;t refresh the running analyses.{" "}
          {SERVER_UNREACHABLE_MESSAGE}
        </Notice>
      )}

      {view.kind === "loading" && <LibrarySkeleton layout={shownLayout} />}

      {view.kind === "error" && (
        <ErrorState
          alert
          title="Couldn't load the library"
          message={view.message}
          primaryAction={
            <Button
              variant="primary"
              size="md"
              onClick={() => reload({}, { skeleton: true })}
            >
              Try again
            </Button>
          }
        />
      )}

      {libraryEmpty && (
        <EmptyState
          icon={<LibraryIcon />}
          title="No analyses yet"
          description="Every VOD you analyze lands here, ready to open."
          action={
            <ButtonLink href="/" variant="primary" size="md">
              Analyze a VOD
            </ButtonLink>
          }
          secondaryAction={
            <ButtonLink href="/channels" variant="secondary" size="md">
              Track a channel
            </ButtonLink>
          }
          className="pt-[18vh]"
        />
      )}

      {view.kind === "loaded" && items.length === 0 && hasFilters && (
        <EmptyState
          icon={<SearchIcon />}
          title="No matching analyses"
          description={noMatchDescription(request.query, request.filter)}
          action={
            <Button variant="secondary" size="md" onClick={clearFilters}>
              Clear filters
            </Button>
          }
        />
      )}

      {view.kind === "loaded" && items.length > 0 && (
        <div
          aria-busy={!settled}
          className={`flex flex-col gap-8 transition-opacity duration-200 ${
            settled ? "" : "opacity-60"
          }`}
        >
          {shownLayout === "channels" && (
            <ul
              role="list"
              aria-label="Channels"
              className="flex flex-col gap-10"
            >
              {channels.map((channel) => (
                <ChannelSection
                  key={channel.key}
                  channel={channel}
                  actions={actions}
                  flashId={flashId}
                  selectionFor={selectionFor}
                  onShowAll={(picked) => selectChannel(picked.param)}
                />
              ))}
            </ul>
          )}

          {shownLayout === "gallery" && (
            <ul role="list" aria-label="Analyses" className={GALLERY_GRID}>
              {shown.map((job) => (
                <JobTile
                  key={job.job_id}
                  job={job}
                  actions={actions}
                  highlighted={flashId === job.job_id}
                  showChannel={showChannel}
                  selection={selectionFor(job)}
                />
              ))}
            </ul>
          )}

          {shownLayout === "all" && (
            <ul role="list" aria-label="Analyses" className="flex flex-col">
              {shown.map((job) => (
                <JobRow
                  key={job.job_id}
                  job={job}
                  actions={actions}
                  highlighted={flashId === job.job_id}
                  showChannel={showChannel}
                  selection={selectionFor(job)}
                />
              ))}
            </ul>
          )}

          {loadMoreError && (
            <Notice role="alert" tone="danger">
              {loadMoreError}
            </Notice>
          )}

          {hasMore && (
            <div
              ref={loadMoreRef}
              className="flex flex-wrap items-center justify-center gap-3"
            >
              <p className="text-2xs text-ink-tertiary tabular-nums">
                Showing {shown.length} of {total}
              </p>
              <Button
                variant="secondary"
                size="md"
                disabled={loadingMore || !settled}
                onClick={() => {
                  void handleLoadMore();
                }}
              >
                {loadingMore ? "Loading more…" : "Load more"}
              </Button>
            </div>
          )}
        </div>
      )}

      {selecting && (
        <LibrarySelectionBar
          count={selected.size}
          allSelected={allSelected}
          busy={selectBusy || !viewReady}
          onSelectAll={() => void selectAll()}
          onSelectNone={() => {
            setSelected(new Map());
            setSelectedAll(false);
          }}
          onDelete={deleteSelected}
          onClearAll={() => void clearAll()}
          onExit={exitSelectMode}
        />
      )}

      {details && (
        <JobDetailsDialog
          job={live(details)}
          onClose={() => setDetails(null)}
        />
      )}
      {reanalyzing && (
        <ReanalyzeDialog
          job={reanalyzing}
          onConfirm={() => reanalyze(reanalyzing)}
          onClose={() => setReanalyzing(null)}
        />
      )}
      {deletion && (
        <DeleteJobDialog
          request={{ ...deletion, jobs: deletion.jobs.map(live) }}
          onChange={(deleteExports) =>
            setDeletion((value) => value && { ...value, deleteExports })
          }
          onConfirm={() => void confirmDelete()}
          onClose={() => setDeletion(null)}
        />
      )}
    </div>
  );
}
