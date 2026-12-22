"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { SampleUnavailable } from "@/components/sample/sample-unavailable";
import { FocusTopBar } from "@/components/shell/focus-shell";
import { MainContent } from "@/components/shell/main-content";
import { AttachedFile, uploadPercent } from "@/components/start/attached-file";
import { toneStyle } from "@/components/start/output-tone";
import { Avatar } from "@/components/ui/avatar";
import { Button, ButtonLink, FOCUS_RING } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { ErrorState } from "@/components/ui/error-state";
import { IconButton } from "@/components/ui/icon-button";
import {
  CheckCircleIcon,
  ClockIcon,
  CloseIcon,
  FileVideoIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { Notice } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import {
  apiMode,
  ApiRequestError,
  getApiClient,
  requestErrorMessage,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import {
  missingCredentials,
  TWITCH_CREDENTIALS_MESSAGE,
} from "@/lib/api/errors";
import type {
  Activity,
  ApiError,
  Health,
  Job,
  ProfileSettings,
  VodInfo,
} from "@/lib/api/types";
import { isYouTubeVideoId, parseVod } from "@/lib/api/vod";
import { channelPageHref } from "@/lib/library";
import { formatBroadcastDate, localFileName } from "@/lib/format";
import {
  loadProfiles,
  pickProfile,
  serverCapabilities,
  type ServerCapabilities,
} from "@/lib/profiles";
import { noteAnalysisStarted } from "@/lib/start-session";
import {
  canRetryUpload,
  removeUpload,
  retryUpload,
  useUpload,
  waitForUpload,
} from "@/lib/upload-store";
import {
  blockInSample,
  isSampleMode,
  SAMPLE_BLOCKED_CODE,
} from "@/lib/sample-mode";
import { lookupVod } from "@/lib/vod-lookup";

import { CredentialsHelp } from "./credentials-help";
import { Customise } from "./customise";
import {
  FindMomentsButton,
  MobileSubmitBar,
  type SubmitPhase,
} from "./find-moments";
import { RangeStrip } from "./range-strip";
import {
  draftFromProfile,
  draftTone,
  formatSpan,
  hasOutput,
  jobRequest,
  largeThumbnailUrl,
  rangeEditable,
  withRangeEnd,
  withRangeMoved,
  withRangeStart,
  type SetupDraft,
  type VideoSource,
} from "./setup-options";

const LOADING = { kind: "loading" } as const satisfies Load;

const INVALID_LINK = {
  kind: "failed",
  videoId: null,
  error: {
    code: "invalid_vod_link",
    message:
      "That isn't a stream or video link. Go back and paste a Twitch VOD (twitch.tv/videos/…) or YouTube video link.",
    details: null,
  },
} as const satisfies Load;

/** The page's data; `videoId` says which VOD it's for (the URL can change under the page). */
type Load =
  | { kind: "loading" }
  | { kind: "sample-unsupported"; videoId: string | null }
  | { kind: "failed"; videoId: string | null; error: ApiError | null }
  | {
      kind: "ready";
      videoId: string;
      info: VodInfo;
      settings: ProfileSettings;
      capabilities: ServerCapabilities;
    };

/** Which button started the submit: Find moments, or Re-analyze on a VOD analyzed before. */
type SubmitAction = "find" | "reanalyze";

/** The page's grid: the cover and the range on the left, the VOD and the actions beside it. */
const GRID =
  "grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,1.55fr)_minmax(20rem,1fr)] xl:gap-x-14";

function SetupSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading the VOD…" className={GRID}>
      <div className="flex flex-col gap-5">
        <Skeleton className="aspect-video w-full rounded-large" />
        <Skeleton className="h-14 w-full rounded-[8px]" />
      </div>
      <div className="flex flex-col gap-4 lg:pt-2">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-3/4" />
        <Skeleton className="mt-6 h-12 w-48 rounded-pill max-lg:hidden" />
      </div>
    </div>
  );
}

function LookupFailure({
  error,
  onRetry,
}: {
  error: ApiError | null;
  onRetry: () => void;
}) {
  const code = error?.code ?? null;
  const back = (
    <ButtonLink
      href="/"
      variant={code === "twitch_credentials_missing" ? "secondary" : "primary"}
    >
      Go back
    </ButtonLink>
  );
  if (code === "twitch_credentials_missing") {
    return (
      <ErrorState
        heading="h2"
        alert
        title="Twitch credentials are missing"
        message={TWITCH_CREDENTIALS_MESSAGE}
        primaryAction={<CredentialsHelp missing={missingCredentials(error)} />}
        secondaryAction={
          <>
            <Button variant="secondary" onClick={onRetry}>
              Try again
            </Button>
            {back}
          </>
        }
      />
    );
  }
  const linkProblem =
    code === "invalid_vod_link" ||
    code === "vod_unavailable" ||
    code === "vod_unsupported";
  return (
    <ErrorState
      heading="h2"
      alert
      title={
        linkProblem ? "This VOD can't be analyzed" : "Couldn't look up the VOD"
      }
      message={error?.message ?? SERVER_UNREACHABLE_MESSAGE}
      primaryAction={back}
      secondaryAction={
        linkProblem ? undefined : (
          <Button variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    />
  );
}

/** The VOD's cover, as large as the column: Twitch's bigger thumbnail, else the one it gave. */
function Cover({ info }: { info: VodInfo }) {
  const large = largeThumbnailUrl(info.thumbnail_url);
  const [src, setSrc] = useState(large);
  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-large bg-surface-media">
      {src ? (
        // Twitch thumbnails are remote images.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          onError={() => {
            if (src !== info.thumbnail_url) setSrc(info.thumbnail_url);
          }}
          className="size-full object-cover"
        />
      ) : (
        <span
          aria-hidden="true"
          className="flex size-full items-center justify-center bg-[radial-gradient(circle_at_50%_40%,color-mix(in_oklab,var(--tone)_22%,var(--surface-control)),var(--surface-panel)_75%)]"
        >
          <Avatar
            src={info.profile_image_url}
            name={info.broadcaster_display_name}
            size="2xl"
            decorative
          />
        </span>
      )}
    </div>
  );
}

/** An analysis of this VOD is waiting or running: open its progress instead of starting one. */
function AnalyzingNow({ jobId }: { jobId: string }) {
  return (
    <div
      data-testid="analyzing-now"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-l-2 border-accent py-1 pl-3"
    >
      <p className="flex items-center gap-1.5 text-sm font-medium text-ink-primary">
        <ClockIcon className="size-4 text-ink-secondary" />
        Already being analyzed
      </p>
      <ButtonLink
        href={`/jobs/${encodeURIComponent(jobId)}/results`}
        variant="secondary"
        size="sm"
      >
        See progress
      </ButtonLink>
    </div>
  );
}

/** "Analyzed before": open those results, or start a new analysis of the VOD. */
function AnalyzedBefore({
  jobId,
  busy,
  disabled,
  onReanalyze,
}: {
  jobId: string;
  busy: boolean;
  disabled: boolean;
  onReanalyze: () => void;
}) {
  return (
    <div
      data-testid="analyzed-before"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-l-2 border-status-done py-1 pl-3"
    >
      <p className="flex items-center gap-1.5 text-sm font-medium text-ink-primary">
        <CheckCircleIcon className="size-4 text-status-done" />
        Analyzed before
      </p>
      <div className="flex flex-wrap items-center gap-1">
        <ButtonLink
          href={`/jobs/${encodeURIComponent(jobId)}/results`}
          variant="secondary"
          size="sm"
        >
          Open previous results
        </ButtonLink>
        {/* Find moments reuses a finished analysis with the same settings; this one doesn't. */}
        <Tooltip
          content="Analyze it again from scratch, even with the same settings"
          describe
        >
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-busy={busy || undefined}
            onClick={onReanalyze}
          >
            <RefreshIcon
              className={`size-4 ${busy ? "motion-safe:animate-spin" : ""}`}
            />
            {busy ? "Starting…" : "Re-analyze"}
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

/** The setup page's path. */
const SETUP_PATH = "/new";

/**
 * The setup page's own query. Next keeps the page mounted in a hidden `<Activity>` after it's
 * left (#184), and the URL hooks then follow the page now showing: this keeps the last query
 * seen on `/new`, so the hidden page doesn't render a missing `vod` ("can't be analyzed") behind
 * the next page.
 */
function useSetupParams(): ReturnType<typeof useSearchParams> {
  const live = useSearchParams();
  const showing = usePathname() === SETUP_PATH;
  const [own, setOwn] = useState(live);
  if (showing && live !== own) setOwn(live);
  return showing ? live : own;
}

/** Where a new job opens: its page, which shows the progress while it runs (#264). */
export function jobPageHref(job: Job, reused: boolean): string {
  const base = `/jobs/${encodeURIComponent(job.job_id)}/results`;
  // A finished analysis came back (the same one was done before): say so on its results, since
  // a new layout or caption style isn't applied to the clips it already has.
  return reused ? `${base}?reused=1` : base;
}

/**
 * The setup page (`/new?vod=…&profile=…[&upload=…|&path=…]`): the VOD's cover as large as the
 * page allows with its title beside it, the range under the cover, and "Find moments", which
 * creates the job and opens its page. The options start from the profile the start page picked
 * and fold away under "Customise". A VOD analyzed before says so, with its results and a
 * re-analysis one click away.
 */
export function SetupView() {
  const router = useRouter();
  const params = useSetupParams();
  const vodParam = params.get("vod") ?? "";
  const profileParam = params.get("profile");
  const uploadKey = params.get("upload");
  const pathParam = params.get("path")?.trim() || null;
  const videoId = parseVod(vodParam);

  const sample = isSampleMode();
  const [loaded, setLoad] = useState<Load>(LOADING);
  const load: Load =
    videoId === null
      ? sample
        ? { kind: "sample-unsupported", videoId: null }
        : INVALID_LINK
      : loaded.kind !== "loading" && loaded.videoId !== videoId
        ? LOADING
        : loaded;
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<SetupDraft | null>(null);
  // Which VOD and profile the draft was started for. Next shows a kept page again on Back and
  // re-runs its effects (#184): the same VOD and profile keep what the user set.
  const draftFor = useRef<string | null>(null);
  // The earlier analysis's activity, with the job it belongs to: the page outlives a VOD (#184),
  // so a VOD without an earlier analysis must not draw the one opened before it (#304).
  const [earlier, setEarlier] = useState<{
    jobId: string;
    activity: Activity | null;
  } | null>(null);
  const [phase, setPhase] = useState<SubmitPhase>({ kind: "idle" });
  const [action, setAction] = useState<SubmitAction>("find");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submitSeq = useRef(0);
  const upload = useUpload(uploadKey);

  useEffect(() => {
    if (videoId === null) return;
    let cancelled = false;
    async function loadSetup(id: string) {
      if (sample) {
        const list = await getApiClient().listJobs({ limit: 50 });
        if (cancelled) return;
        if (!list.items.some((job) => job.video_id === id)) {
          setLoad({ kind: "sample-unsupported", videoId: id });
          return;
        }
      }
      const [info, settings, health] = await Promise.all([
        lookupVod(id, { fresh: attempt > 0 }),
        loadProfiles(),
        getApiClient()
          .getHealth()
          .catch((): Health | null => null),
      ]);
      if (cancelled) return;
      const capabilities = serverCapabilities(health);
      const key = `${id}|${profileParam ?? ""}`;
      if (draftFor.current !== key) {
        const profile = pickProfile(settings, profileParam);
        const started = draftFromProfile(
          profile,
          capabilities,
          info.duration_s,
        );
        // Find moments keeps an earlier analysis's clip count (§ 3.1), so the page starts from
        // it: the number shown is the number of clips that comes back.
        const earlierCount = info.existing_job_id
          ? await getApiClient()
              .getJob(info.existing_job_id)
              .then((job) => job.options?.clip_count ?? null)
              .catch(() => null)
          : null;
        if (cancelled) return;
        setDraft(
          earlierCount === null
            ? started
            : { ...started, clipCount: earlierCount },
        );
        draftFor.current = key;
      }
      setLoad({ kind: "ready", videoId: id, info, settings, capabilities });
    }
    loadSetup(videoId).catch((error: unknown) => {
      if (cancelled) return;
      if (
        error instanceof ApiRequestError &&
        error.error.code === SAMPLE_BLOCKED_CODE
      ) {
        setLoad({ kind: "sample-unsupported", videoId });
        return;
      }
      setLoad({
        kind: "failed",
        videoId,
        error: error instanceof ApiRequestError ? error.error : null,
      });
    });
    return () => {
      cancelled = true;
    };
    // The profile only picks the starting options; changing it later doesn't reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId, attempt, sample]);

  // Pictures from the whole video on the range strip; the in-browser modes have no server for them.
  const framesUrl = useCallback(
    (count: number) =>
      videoId !== null && apiMode() === "http"
        ? getApiClient().resolveUrl(
            `/api/v1/vods/${encodeURIComponent(videoId)}/frames?count=${count}`,
          )
        : null,
    [videoId],
  );

  // An earlier analysis of this VOD draws its chat activity (or loudness) on the range strip.
  const existingJobId =
    load.kind === "ready" ? load.info.existing_job_id : null;
  const activity =
    existingJobId !== null && earlier?.jobId === existingJobId
      ? earlier.activity
      : null;
  useEffect(() => {
    if (!existingJobId) return;
    let cancelled = false;
    getApiClient()
      .getResult(existingJobId)
      .then((result) => {
        if (!cancelled) {
          setEarlier({
            jobId: existingJobId,
            activity: result.activity ?? null,
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [existingJobId]);

  // Next keeps a page it leaves in a hidden <Activity> and shows it again on Back (#184): drop a
  // pending submit so the button works when the page comes back.
  useLayoutEffect(() => {
    return () => {
      submitSeq.current += 1;
      setPhase({ kind: "idle" });
    };
  }, []);

  const replaceParam = useCallback(
    (name: string) => {
      const next = new URLSearchParams(params.toString());
      next.delete(name);
      router.replace(`/new?${next.toString()}`, { scroll: false });
    },
    [params, router],
  );

  let content: ReactNode;
  let tone = draft ? draftTone(draft) : "clips";
  if (load.kind === "loading" || (load.kind === "ready" && !draft)) {
    content = <SetupSkeleton />;
  } else if (load.kind === "sample-unsupported") {
    content = (
      <div className="mx-auto w-full max-w-[35rem] pt-6">
        <SampleUnavailable
          action="analyze"
          secondaryAction={
            <ButtonLink href="/library" variant="secondary">
              Open the Library
            </ButtonLink>
          }
        />
      </div>
    );
  } else if (load.kind === "failed") {
    content = (
      <div className="mx-auto w-full max-w-[35rem] pt-6">
        <h1 className="sr-only">New analysis</h1>
        <LookupFailure
          error={load.error}
          onRetry={() => {
            setLoad(LOADING);
            setAttempt((n) => n + 1);
          }}
        />
      </div>
    );
  } else {
    const { info, capabilities } = load;
    const channelHref = channelPageHref(info);
    const current = draft as SetupDraft;
    tone = draftTone(current);
    const uploadLost = uploadKey !== null && upload === null;
    const uploadFailed =
      upload !== null &&
      (upload.status === "failed" || upload.status === "cancelled");
    const blockedReason = !hasOutput(current)
      ? "Choose what to make under Customise."
      : uploadLost
        ? "Attach the video file again or remove it."
        : uploadFailed
          ? "The video upload didn't finish. Try it again or remove the file."
          : null;
    const canSubmit = blockedReason === null;
    const busy = phase.kind !== "idle";

    async function submit(kind: SubmitAction) {
      if (!canSubmit || phase.kind !== "idle") return;
      // Sample mode (#347): analyses run in the app; the note says so.
      if (blockInSample(kind === "reanalyze" ? "reanalyze" : "analyze")) return;
      const seq = ++submitSeq.current;
      setAction(kind);
      setSubmitError(null);
      let source: VideoSource = { kind: "none" };
      if (uploadKey) {
        setPhase({
          kind: "uploading",
          percent: upload ? uploadPercent(upload) : null,
        });
        try {
          const done = await waitForUpload(uploadKey);
          source = { kind: "upload", uploadId: done.upload_id };
        } catch {
          // The file chip shows what went wrong and offers a retry.
          if (seq === submitSeq.current) setPhase({ kind: "idle" });
          return;
        }
        if (seq !== submitSeq.current) return;
      } else if (pathParam) {
        source = { kind: "path", path: pathParam };
      }
      setPhase({ kind: "creating" });
      try {
        // Re-analyze asks for a fresh analysis with these settings, or joins one already active;
        // Find moments reuses a finished one of the same analysis (§ 3.1).
        const { job } = await getApiClient().createJob({
          ...jobRequest({
            videoId: info.video_id,
            draft: current,
            durationS: info.duration_s,
            source,
          }),
          ...(kind === "reanalyze" ? { reanalyze: true } : {}),
        });
        if (seq !== submitSeq.current) return;
        // The next visit to the start page begins with an empty form.
        noteAnalysisStarted();
        router.push(jobPageHref(job, job.state === "done"));
      } catch (error) {
        if (seq !== submitSeq.current) return;
        setPhase({ kind: "idle" });
        setSubmitError(requestErrorMessage(error));
      }
    }

    // Keep the uploading label's percent current while the submit waits for the upload.
    const shownPhase: SubmitPhase =
      phase.kind === "uploading" && upload
        ? { kind: "uploading", percent: uploadPercent(upload) }
        : phase;
    const findPhase: SubmitPhase =
      action === "find" ? shownPhase : { kind: "idle" };
    const message = submitError ?? blockedReason;

    content = (
      <>
        <div className={GRID}>
          {/* Two columns from 1024px: the cover with the range under it, the VOD and the actions
              beside them. On a phone one column in the same order, so focus follows the eye. */}
          <div className="flex min-w-0 flex-col gap-5">
            <div className="min-w-0">
              <Cover info={info} />
            </div>
            <div className="min-w-0">
              <RangeStrip
                durationS={info.duration_s}
                draft={current}
                activity={activity}
                disabled={!rangeEditable(info.duration_s)}
                youtube={isYouTubeVideoId(info.video_id)}
                framesUrl={framesUrl}
                onStart={(s) =>
                  setDraft((d) =>
                    d ? withRangeStart(d, s, info.duration_s) : d,
                  )
                }
                onEnd={(s) =>
                  setDraft((d) => (d ? withRangeEnd(d, s, info.duration_s) : d))
                }
                onMove={(s) =>
                  setDraft((d) =>
                    d ? withRangeMoved(d, s, info.duration_s) : d,
                  )
                }
              />
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-6 lg:pt-1">
            <div className="flex min-w-0 flex-col gap-3">
              {channelHref === null ? (
                <span className="inline-flex items-center gap-2 self-start pr-2 text-sm font-medium text-ink-secondary">
                  <Avatar
                    src={info.profile_image_url}
                    name={info.broadcaster_display_name}
                    size="sm"
                    decorative
                  />
                  {info.broadcaster_display_name}
                </span>
              ) : (
                <Link
                  href={channelHref}
                  className={`inline-flex items-center gap-2 self-start rounded-pill pr-2 text-sm font-medium text-ink-secondary transition-colors hover:text-ink-primary ${FOCUS_RING}`}
                >
                  <Avatar
                    src={info.profile_image_url}
                    name={info.broadcaster_display_name}
                    size="sm"
                    decorative
                  />
                  {info.broadcaster_display_name}
                </Link>
              )}
              <h1 className="line-clamp-4 text-[clamp(1.375rem,2.2vw,2rem)] leading-tight font-semibold tracking-[-0.015em] text-balance break-words text-ink-primary">
                {info.title}
              </h1>
              <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink-secondary tabular-nums">
                <span>{formatBroadcastDate(info.created_at)}</span>
                <span className="inline-flex items-center gap-1.5">
                  <ClockIcon className="size-4 text-ink-tertiary" />
                  <span className="sr-only">Length </span>
                  {formatSpan(info.duration_s)}
                </span>
              </p>
            </div>

            <div className="flex min-w-0 flex-col gap-6">
              {info.active_job_id && (
                <AnalyzingNow jobId={info.active_job_id} />
              )}
              {info.existing_job_id && (
                <AnalyzedBefore
                  jobId={info.existing_job_id}
                  busy={action === "reanalyze" && busy}
                  disabled={!canSubmit || busy}
                  onReanalyze={() => void submit("reanalyze")}
                />
              )}

              {uploadKey && upload && (
                <AttachedFile
                  entry={upload}
                  prefix="Using your file:"
                  canRetry={canRetryUpload(uploadKey)}
                  onRetry={() => retryUpload(uploadKey)}
                  onRemove={() => {
                    removeUpload(uploadKey);
                    replaceParam("upload");
                  }}
                />
              )}
              {uploadLost && (
                <Notice
                  tone="signal"
                  role="status"
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => replaceParam("upload")}
                    >
                      Remove file
                    </Button>
                  }
                >
                  The file upload stopped when the page reloaded. Go back to
                  attach it again, or analyze without it.
                </Notice>
              )}
              {!uploadKey && pathParam && (
                <div className="flex min-w-0 items-center gap-2.5 rounded-control bg-surface-control py-1.5 pr-1 pl-2.5 text-sm">
                  <FileVideoIcon className="size-4 text-ink-secondary" />
                  <span className="min-w-0 flex-1 truncate" title={pathParam}>
                    <span className="text-ink-secondary">
                      Using your file:{" "}
                    </span>
                    {localFileName(pathParam)}
                  </span>
                  <IconButton
                    label="Remove file"
                    size="sm"
                    onClick={() => replaceParam("path")}
                  >
                    <CloseIcon />
                  </IconButton>
                </div>
              )}

              <div className="flex flex-col gap-2 max-lg:hidden">
                <FindMomentsButton
                  phase={findPhase}
                  disabled={!canSubmit || busy}
                  onClick={() => void submit("find")}
                  className="self-start"
                />
                {blockedReason && !submitError && (
                  <p className="text-sm text-ink-tertiary">{blockedReason}</p>
                )}
              </div>
              {/* Shown under the button on a desktop; on a phone the bottom bar shows it, and
                  screen readers still hear it from here. */}
              {submitError && (
                <p
                  role="alert"
                  className="-mt-4 text-sm text-status-failed max-lg:sr-only"
                >
                  {submitError}
                </p>
              )}

              <Customise
                draft={current}
                durationS={info.duration_s}
                capabilities={capabilities}
                onChange={setDraft}
              />
            </div>
          </div>
        </div>
        <MobileSubmitBar
          phase={findPhase}
          canSubmit={canSubmit && !busy}
          message={message}
          failed={submitError !== null}
          onSubmit={() => void submit("find")}
        />
      </>
    );
  }

  return (
    <>
      <FocusTopBar back={{ href: "/", label: "Back" }} title={null} />
      <MainContent
        style={toneStyle(tone)}
        className="mx-auto w-full max-w-[96rem] flex-1 px-4 pt-2 pb-36 sm:px-8 sm:pt-4 lg:px-10 lg:pb-16"
      >
        {content}
      </MainContent>
    </>
  );
}
