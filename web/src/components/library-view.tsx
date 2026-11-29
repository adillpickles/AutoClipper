"use client";

import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  DeleteJobDialog,
  JobDetailsDialog,
  ReanalyzeDialog,
  type DeleteRequest,
} from "@/components/library/job-dialogs";
import {
  ChannelCard,
  JobRow,
  JobTile,
  jobElementId,
  type JobActions,
} from "@/components/library/job-items";
import {
  readLibraryLayout,
  saveLibraryLayout,
  useHydrated,
} from "@/components/library/layout-store";
import {
  CHANNEL_GRID,
  GALLERY_GRID,
  LibrarySkeleton,
} from "@/components/library/library-skeleton";
import { LibraryToolbar } from "@/components/library/library-toolbar";
import { Button, ButtonLink } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { LibraryIcon, SearchIcon } from "@/components/ui/icons";
import { Notice } from "@/components/ui/notice";
import {
  ApiRequestError,
  getApiClient,
  POLL_INTERVAL_MS,
} from "@/lib/api/client";
import { onJobsChanged } from "@/lib/api/events";
import type { JobSummary, State } from "@/lib/api/types";
import {
  analysesLabel,
  channelKey,
  channelName,
  countByState,
  groupByChannel,
  isJobOrRenderActive,
  libraryUrl,
  loadAllJobs,
  loadPages,
  loadStatusCounts,
  matchesQuery,
  NO_CHANNEL,
  PAGE_SIZE,
  parseStateFilter,
  UNKNOWN_CHANNEL_NAME,
  type JobPage,
  type LibraryLayout,
  type StateFilter,
  type StatusCounts,
} from "@/lib/library";
import { schedulePoll as pollAfter } from "@/lib/poll";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

// Back off on network errors (2, 4, 8 s, capped at 10 s) and give up after about a minute (§ 9.1).
const FIRST_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 10_000;
const GIVE_UP_AFTER_MS = 60_000;
/** How long after typing the search runs. */
const SEARCH_DELAY_MS = 250;
/** How long a `?highlight=` tile keeps its outline. */
const HIGHLIGHT_MS = 2400;

type LoadView =
  { kind: "loading" } | { kind: "loaded" } | { kind: "error"; message: string };

/** What the list shows. Every change makes a new `generation`; older answers are dropped. */
interface ListRequest {
  query: string;
  filter: StateFilter;
  /** A channel key (`channelKey`) the gallery is narrowed to. */
  channel: string | null;
  /**
   * Load every matching job instead of pages: grouping by channel and narrowing to one channel
   * happen here, since the API filters by text and state only (§ 3.7).
   */
  full: boolean;
  generation: number;
  count: number;
}

type JobList = JobPage & { generation: number };

interface ChannelLabel {
  name: string;
  avatarUrl: string | null;
}

function isFull(layout: LibraryLayout, channel: string | null): boolean {
  return layout === "channels" || channel !== null;
}

/** Whether a job still belongs in the list it was loaded into. */
function stillMatches(job: JobSummary, request: ListRequest): boolean {
  if (request.filter !== "all" && job.state !== request.filter) return false;
  if (request.channel !== null && channelKey(job) !== request.channel) {
    return false;
  }
  return matchesQuery(job, request.query);
}

/** The list for `request`, and in full mode the chips' counts within the channel and search. */
async function loadList(
  request: ListRequest,
  count: number,
): Promise<{ page: JobPage; counts: StatusCounts | null }> {
  if (request.full) {
    const all = await loadAllJobs({ q: request.query || undefined });
    const scoped =
      request.channel === null
        ? all
        : all.filter((job) => channelKey(job) === request.channel);
    const items =
      request.filter === "all"
        ? scoped
        : scoped.filter((job) => job.state === request.filter);
    return {
      page: { items, total: items.length, nextCursor: null },
      counts: countByState(scoped),
    };
  }
  const page = await loadPages(
    {
      q: request.query || undefined,
      state: request.filter === "all" ? undefined : request.filter,
    },
    count,
  );
  return { page, counts: null };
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

/**
 * The Library (§ 3.7): every analysis as a gallery of thumbnails (default), compact rows, or
 * grouped by channel, with search, status filters and live progress on running jobs.
 *
 * The status filter and channel live in the URL (`?state=running&channel=…`, so the sidebar's
 * "2 running" link works), the view in localStorage. `?highlight=<job_id>` outlines a job and
 * scrolls to it. Loaded pages poll `POST /jobs/status` in one batch while anything in them is
 * queued, running or rendering, and the list refreshes whenever the app creates, re-analyzes or
 * deletes a job.
 */
export function LibraryView() {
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
      full: isFull(layout, urlChannel),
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
    generation: -1,
  });
  const { items, total, nextCursor } = list;
  const [counts, setCounts] = useState<StatusCounts | null>(null);
  const [countsNonce, setCountsNonce] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [pollOffline, setPollOffline] = useState(false);
  const [pollAttempt, setPollAttempt] = useState(0);
  const [highlight, setHighlight] = useState<string | null>(urlHighlight);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [details, setDetails] = useState<JobSummary | null>(null);
  const [reanalyzing, setReanalyzing] = useState<JobSummary | null>(null);
  const [deletion, setDeletion] = useState<DeleteRequest | null>(null);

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
  const channelLabels = useRef(new Map<string, ChannelLabel>());
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  const commitList = useCallback(
    (next: JobPage, generation: number, membershipChanged = true) => {
      if (membershipChanged) listRevision.current += 1;
      listRef.current = { ...next, generation };
      setList(listRef.current);
      for (const job of next.items) {
        const key = channelKey(job);
        if (key !== NO_CHANNEL && !channelLabels.current.has(key)) {
          channelLabels.current.set(key, {
            name: channelName(job),
            avatarUrl: job.profile_image_url ?? null,
          });
        }
      }
    },
    [],
  );

  /** Start a new request; the skeleton shows when what's on screen won't fit the answer. */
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
      if (
        skeleton ||
        next.full !== current.full ||
        next.channel !== current.channel
      ) {
        setView({ kind: "loading" });
      }
      setLoadingMore(false);
      setLoadMoreError(null);
      setPollOffline(false);
      requestRef.current = next;
      setRequest(next);
    },
    [],
  );

  /** Reload what's shown without a skeleton, keeping as many rows as are loaded. */
  const refresh = useCallback(() => {
    reload({
      count: Math.max(PAGE_SIZE, listRef.current.items.length),
    });
    setCountsNonce((n) => n + 1);
  }, [reload]);

  const changeLayout = useCallback(
    (next: LibraryLayout, channel = requestRef.current.channel) => {
      layoutRef.current = next;
      setLayout(next);
      saveLibraryLayout(next);
      if (next !== "channels") lastJobLayout.current = next;
      const nextChannel = next === "channels" ? null : channel;
      const full = isFull(next, nextChannel);
      const current = requestRef.current;
      if (full !== current.full || nextChannel !== current.channel) {
        reload({ channel: nextChannel, full });
      }
    },
    [reload],
  );

  function writeUrl(filter: StateFilter, channel: string | null) {
    // Next.js keeps useSearchParams in step with history.replaceState, without a navigation.
    window.history.replaceState(
      null,
      "",
      libraryUrl({ state: filter, channel }),
    );
  }

  // The URL changed from outside (the sidebar's "2 running" link, back/forward): follow it.
  useEffect(() => {
    const current = requestRef.current;
    if (current.filter === urlFilter && current.channel === urlChannel) return;
    if (urlChannel && layoutRef.current === "channels") {
      changeLayout(lastJobLayout.current, urlChannel);
    }
    reload({
      filter: urlFilter,
      channel: urlChannel,
      full: isFull(layoutRef.current, urlChannel),
    });
  }, [urlFilter, urlChannel, reload, changeLayout]);

  // A new `?highlight=` (a job just created elsewhere): show jobs and find it.
  useEffect(() => {
    if (!urlHighlight) return;
    setHighlight(urlHighlight);
    if (layoutRef.current === "channels") {
      changeLayout(lastJobLayout.current);
    }
  }, [urlHighlight, changeLayout]);

  // Search follows the text after a short pause.
  useEffect(() => {
    const query = searchInput.trim();
    if (query === requestRef.current.query) return;
    const timer = setTimeout(() => reload({ query }), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [searchInput, reload]);

  // Load the list.
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const { generation } = request;
    loadList(request, request.count)
      .then(({ page, counts: listCounts }) => {
        if (cancelled || requestRef.current.generation !== generation) return;
        commitList(page, generation);
        if (listCounts) setCounts(listCounts);
        setView({ kind: "loaded" });
      })
      .catch((error: unknown) => {
        if (cancelled || requestRef.current.generation !== generation) return;
        setView({
          kind: "error",
          message: errorMessage(
            error,
            "Can't reach the server. Check that AutoClipper is running, then try again.",
          ),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [hydrated, request, commitList]);

  // The chips' counts when the list is paged: one small request per state.
  const pagedCounts = hydrated && !request.full;
  useEffect(() => {
    if (!pagedCounts) return;
    let cancelled = false;
    loadStatusCounts(request.query).then(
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
  }, [pagedCounts, request.query, countsNonce]);

  // Refresh when the app creates, re-analyzes or deletes a job elsewhere (the start page, the
  // results page, another of this page's dialogs is handled where it happens).
  useEffect(
    () =>
      onJobsChanged(() => {
        if (mutating.current === 0) refresh();
      }),
    [refresh],
  );

  const hasActive =
    view.kind === "loaded" &&
    list.generation === request.generation &&
    items.some(isJobOrRenderActive);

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
        const previous = new Map(
          current.items.map((job) => [job.job_id, job.state]),
        );
        const moved = updates.filter(
          (job) => previous.get(job.job_id) !== job.state,
        );
        const changedMembership =
          updates.length !== ids.length ||
          updates.some((job) => !stillMatches(job, request));
        if (changedMembership) {
          // A tracked job disappeared or moved out of the current filter.
          const { page, counts: listCounts } = await loadList(
            request,
            Math.max(PAGE_SIZE, current.items.length),
          );
          if (isStale()) return;
          commitList(page, generation);
          if (listCounts) setCounts(listCounts);
          else setCountsNonce((n) => n + 1);
        } else {
          const byId = new Map(updates.map((job) => [job.job_id, job]));
          commitList(
            {
              ...current,
              items: current.items.map((job) => byId.get(job.job_id) ?? job),
            },
            generation,
            false,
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
    if (!current.nextCursor || current.generation !== generation) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    const params = {
      q: requestRef.current.query || undefined,
      state:
        requestRef.current.filter === "all"
          ? undefined
          : requestRef.current.filter,
    };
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
        errorMessage(error, "Couldn't load more analyses. Try again."),
      );
    } finally {
      if (requestRef.current.generation === generation) setLoadingMore(false);
    }
  }, [commitList]);

  // Infinite scroll: load the next page once "Load more" comes near the screen. A fresh
  // observer per page reports at once if the button is still in view after a page loads.
  const canLoadMore =
    view.kind === "loaded" &&
    nextCursor !== null &&
    list.generation === request.generation &&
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
  }, [canLoadMore, items.length, handleLoadMore]);

  // Scroll to and outline a highlighted job once it's on screen.
  const showsJobs = layout !== "channels" && view.kind === "loaded";
  useEffect(() => {
    if (!highlight || !showsJobs) return;
    if (!items.some((job) => job.job_id === highlight)) return;
    document.getElementById(jobElementId(highlight))?.scrollIntoView?.({
      block: "center",
      behavior: reducedMotion ? "auto" : "smooth",
    });
    setFlashId(highlight);
    setHighlight(null);
  }, [highlight, showsJobs, items, reducedMotion]);

  useEffect(() => {
    if (!flashId) return;
    const timer = setTimeout(() => setFlashId(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [flashId]);

  function changeFilter(filter: StateFilter) {
    writeUrl(filter, requestRef.current.channel);
    reload({ filter });
  }

  function selectChannel(key: string) {
    writeUrl(requestRef.current.filter, key);
    changeLayout(lastJobLayout.current, key);
  }

  function clearChannel() {
    writeUrl(requestRef.current.filter, null);
    reload({ channel: null, full: isFull(layoutRef.current, null) });
  }

  function clearFilters() {
    setSearchInput("");
    writeUrl("all", null);
    reload({
      query: "",
      filter: "all",
      channel: null,
      full: isFull(layoutRef.current, null),
    });
  }

  async function confirmDelete() {
    if (!deletion || deletion.pending) return;
    const { job, deleteExports } = deletion;
    const jobId = job.job_id;
    setDeletion({ ...deletion, pending: true, error: null });
    mutating.current += 1;
    try {
      await getApiClient().deleteJob(jobId, { deleteExports });
      setDeletion(null);

      const current = listRef.current;
      const latest = requestRef.current;
      const remaining = current.items.filter((item) => item.job_id !== jobId);
      const nextTotal = Math.max(0, current.total - 1);
      if (remaining.length !== current.items.length) {
        commitList(
          {
            items: remaining,
            total: nextTotal,
            nextCursor:
              nextTotal > remaining.length ? current.nextCursor : null,
          },
          current.generation,
        );
        setCounts((value) => moveCount(value, job.state, null));
      }

      if (
        latest.generation !== current.generation ||
        (remaining.length === 0 && current.nextCursor)
      ) {
        reload({
          count: Math.max(
            PAGE_SIZE,
            current.generation === latest.generation
              ? current.items.length
              : latest.count,
          ),
        });
        setCountsNonce((n) => n + 1);
      }
    } catch (error) {
      setDeletion((value) =>
        value && value.job.job_id === jobId
          ? {
              ...value,
              pending: false,
              error: errorMessage(
                error,
                "Couldn't delete this analysis. Check that the server is running and try again.",
              ),
            }
          : value,
      );
    } finally {
      mutating.current -= 1;
    }
  }

  async function reanalyze(job: JobSummary) {
    mutating.current += 1;
    try {
      const { job: next } = await getApiClient().reanalyzeJob(job.job_id);
      setReanalyzing(null);
      setHighlight(next.job_id);
      // The new analysis is queued: show every state so its tile is there to find.
      writeUrl("all", requestRef.current.channel);
      reload({
        filter: "all",
        count: Math.max(PAGE_SIZE, listRef.current.items.length),
      });
      setCountsNonce((n) => n + 1);
    } finally {
      mutating.current -= 1;
    }
  }

  // Dialogs show the job as the latest poll has it (a render that finished unblocks Delete).
  const live = (job: JobSummary) =>
    items.find((item) => item.job_id === job.job_id) ?? job;

  const actions: JobActions = {
    onDetails: setDetails,
    onReanalyze: setReanalyzing,
    onDelete: (job) =>
      setDeletion({ job, deleteExports: false, pending: false, error: null }),
  };

  const hasFilters =
    request.query !== "" ||
    request.filter !== "all" ||
    request.channel !== null;
  const settled = list.generation === request.generation;
  const libraryEmpty =
    view.kind === "loaded" && settled && items.length === 0 && !hasFilters;
  const shownLayout = hydrated ? layout : "gallery";
  const channels = shownLayout === "channels" ? groupByChannel(items) : [];
  const channelLabel: ChannelLabel | null = request.channel
    ? request.channel === NO_CHANNEL
      ? { name: UNKNOWN_CHANNEL_NAME, avatarUrl: null }
      : (channelLabels.current.get(request.channel) ?? {
          name: request.channel,
          avatarUrl: null,
        })
    : null;

  let summary: string | null = null;
  if (view.kind === "loaded") {
    summary =
      shownLayout === "channels"
        ? `${channels.length} ${channels.length === 1 ? "channel" : "channels"} · ${analysesLabel(total)}`
        : analysesLabel(total);
  }

  return (
    <div className="flex flex-col gap-5">
      <h1 className="sr-only">Library</h1>

      {!libraryEmpty && view.kind !== "error" && (
        <LibraryToolbar
          search={searchInput}
          onSearchChange={setSearchInput}
          filter={request.filter}
          counts={counts}
          onFilterChange={changeFilter}
          channel={channelLabel}
          onClearChannel={clearChannel}
          layout={shownLayout}
          onLayoutChange={(next) => changeLayout(next)}
          onRefresh={refresh}
          refreshing={view.kind === "loaded" && !settled}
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
              Retry
            </Button>
          }
        >
          Can&apos;t reach the server to refresh running jobs. Check that
          AutoClipper is running, then try again.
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
              Retry
            </Button>
          }
        />
      )}

      {libraryEmpty && (
        <EmptyState
          icon={<LibraryIcon />}
          title="No analyses yet"
          action={
            <ButtonLink href="/" variant="primary" size="md">
              Analyze a VOD
            </ButtonLink>
          }
          className="pt-[18vh]"
        />
      )}

      {view.kind === "loaded" && items.length === 0 && hasFilters && (
        <EmptyState
          icon={<SearchIcon />}
          title="No matching analyses"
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
          className={`flex flex-col gap-6 transition-opacity duration-200 ${
            settled ? "" : "opacity-60"
          }`}
        >
          {shownLayout === "channels" && (
            <ul role="list" aria-label="Channels" className={CHANNEL_GRID}>
              {channels.map((channel) => (
                <ChannelCard
                  key={channel.key}
                  channel={channel}
                  onSelect={(picked) => {
                    channelLabels.current.set(picked.key, {
                      name: picked.name,
                      avatarUrl: picked.avatarUrl,
                    });
                    selectChannel(picked.key);
                  }}
                />
              ))}
            </ul>
          )}

          {shownLayout === "gallery" && (
            <ul role="list" aria-label="Analyses" className={GALLERY_GRID}>
              {items.map((job) => (
                <JobTile
                  key={job.job_id}
                  job={job}
                  actions={actions}
                  highlighted={flashId === job.job_id}
                />
              ))}
            </ul>
          )}

          {shownLayout === "all" && (
            <ul role="list" aria-label="Analyses" className="flex flex-col">
              {items.map((job) => (
                <JobRow
                  key={job.job_id}
                  job={job}
                  actions={actions}
                  highlighted={flashId === job.job_id}
                />
              ))}
            </ul>
          )}

          {loadMoreError && (
            <Notice role="alert" tone="danger">
              {loadMoreError}
            </Notice>
          )}

          {nextCursor && shownLayout !== "channels" && (
            <div
              ref={loadMoreRef}
              className="flex flex-wrap items-center justify-center gap-3"
            >
              <p className="text-xs text-ink-tertiary tabular-nums">
                Showing {items.length} of {total}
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
          request={{ ...deletion, job: live(deletion.job) }}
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
