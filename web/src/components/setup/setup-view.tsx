"use client";

import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { FocusTopBar } from "@/components/shell/focus-shell";
import { AttachedFile, uploadPercent } from "@/components/start/attached-file";
import { Avatar } from "@/components/ui/avatar";
import { Button, ButtonLink, buttonClasses } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { IconButton } from "@/components/ui/icon-button";
import {
  CaptionsIcon,
  ChevronDownIcon,
  CloseIcon,
  ExternalLinkIcon,
  FileVideoIcon,
  FilmIcon,
  ScissorsIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { MediaChip } from "@/components/ui/media-tile";
import { Menu, MenuItem } from "@/components/ui/menu";
import { Notice } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ThumbPicker } from "@/components/ui/thumb-picker";
import { ApiRequestError, getApiClient } from "@/lib/api/client";
import type {
  Activity,
  ApiError,
  Health,
  Profile,
  ProfileSettings,
  VodInfo,
} from "@/lib/api/types";
import { parseVod } from "@/lib/api/vod";
import { formatBroadcastDate, formatTime, localFileName } from "@/lib/format";
import {
  CAPTION_STYLE_LABELS,
  CLIP_LENGTH_ORDER,
  clipLengthLabel,
  loadProfiles,
  pickProfile,
  serverCapabilities,
  type ServerCapabilities,
} from "@/lib/profiles";
import { markJustRequested } from "@/lib/stage-pacing";
import { noteAnalysisStarted } from "@/lib/start-session";
import {
  canRetryUpload,
  removeUpload,
  retryUpload,
  useUpload,
  waitForUpload,
} from "@/lib/upload-store";
import { lookupVod } from "@/lib/vod-lookup";

import { LayoutPicker } from "./layout-picker";
import { RangeStrip } from "./range-strip";
import {
  applyProfile,
  draftFromProfile,
  hasOutput,
  jobRequest,
  matchesProfile,
  rangeEditable,
  withRangeEnd,
  withRangeMoved,
  withRangeStart,
  type SetupDraft,
  type VideoSource,
} from "./setup-options";
import { CaptionStyleThumb } from "./style-thumbs";
import {
  MobileSubmitBar,
  SetupSummary,
  type SubmitPhase,
} from "./setup-summary";

const CREDENTIALS_DOCS_URL =
  "https://github.com/adillpickles/AutoClipper/blob/main/docs/development/setup.md#twitch-credentials";
const NETWORK_MESSAGE =
  "Can't reach the server. Check that it's running and try again.";

const LOADING = { kind: "loading" } as const satisfies Load;

const INVALID_LINK = {
  kind: "failed",
  videoId: null,
  error: {
    code: "invalid_vod_link",
    message:
      "That isn't a Twitch VOD link. Go back and paste a twitch.tv/videos/… link.",
    details: null,
  },
} as const satisfies Load;

/** The page's data; `videoId` says which VOD it's for (the URL can change under the page). */
type Load =
  | { kind: "loading" }
  | { kind: "failed"; videoId: string | null; error: ApiError | null }
  | {
      kind: "ready";
      videoId: string;
      info: VodInfo;
      settings: ProfileSettings;
      capabilities: ServerCapabilities;
    };

/** A row of the Outputs section: icon, name, an optional (i), a switch, and its options under it. */
function OutputRow({
  icon,
  title,
  info,
  checked,
  disabled = false,
  onCheckedChange,
  children,
}: {
  icon: ReactNode;
  title: string;
  info?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  children?: ReactNode;
}) {
  const labelId = useId();
  return (
    <div className="flex flex-col gap-3 px-2 py-3">
      <div className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-control bg-surface-control text-ink-secondary"
        >
          {icon}
        </span>
        <span id={labelId} className="text-label font-medium text-ink-primary">
          {title}
        </span>
        {info}
        <span className="flex-1" />
        <Switch
          checked={checked}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
          aria-labelledby={labelId}
        />
      </div>
      {children && (
        <div
          inert={!checked || disabled}
          className={`pl-11 transition-opacity duration-150 ${
            checked && !disabled ? "" : "opacity-45"
          }`}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function SetupSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading the VOD…"
      className="grid gap-6 min-[900px]:grid-cols-[minmax(0,35rem)_15rem] min-[900px]:justify-center min-[900px]:gap-10"
    >
      <div className="flex flex-col gap-3">
        <div className="grid gap-4 rounded-large bg-surface-panel p-4 sm:grid-cols-[15rem_minmax(0,1fr)]">
          <Skeleton className="aspect-video" />
          <div className="flex flex-col gap-2.5">
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-11" />
            <Skeleton className="h-8" />
          </div>
        </div>
        <div className="flex flex-col gap-4 rounded-large bg-surface-panel p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-8" />
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-10" />
        <Skeleton className="h-28" />
        <Skeleton className="h-10 rounded-pill" />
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
        message={error?.message ?? ""}
        primaryAction={
          <a
            href={CREDENTIALS_DOCS_URL}
            target="_blank"
            rel="noreferrer"
            className={buttonClasses({ variant: "primary" })}
          >
            How to set them up
            <ExternalLinkIcon className="size-3.5" />
          </a>
        }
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
      message={error?.message ?? NETWORK_MESSAGE}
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

/**
 * The setup page (`/new?vod=…&profile=…[&upload=…|&path=…]`): the VOD with its range and layout,
 * the outputs, and a summary with "Find moments", which creates the job and opens the library.
 */
export function SetupView() {
  const router = useRouter();
  const params = useSearchParams();
  const vodParam = params.get("vod") ?? "";
  const profileParam = params.get("profile");
  const uploadKey = params.get("upload");
  const pathParam = params.get("path")?.trim() || null;
  const videoId = parseVod(vodParam);

  const [loaded, setLoad] = useState<Load>(LOADING);
  const load: Load =
    videoId === null
      ? INVALID_LINK
      : loaded.kind !== "loading" && loaded.videoId !== videoId
        ? LOADING
        : loaded;
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<SetupDraft | null>(null);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [phase, setPhase] = useState<SubmitPhase>({ kind: "idle" });
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submitSeq = useRef(0);
  const upload = useUpload(uploadKey);

  useEffect(() => {
    if (videoId === null) return;
    let cancelled = false;
    Promise.all([
      lookupVod(videoId, { fresh: attempt > 0 }),
      loadProfiles(),
      getApiClient()
        .getHealth()
        .catch((): Health | null => null),
    ])
      .then(([info, settings, health]) => {
        if (cancelled) return;
        const capabilities = serverCapabilities(health);
        const profile = pickProfile(settings, profileParam);
        setProfileId(profile.profile_id);
        setDraft(draftFromProfile(profile, capabilities, info.duration_s));
        setLoad({ kind: "ready", videoId, info, settings, capabilities });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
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
  }, [videoId, attempt]);

  // An earlier analysis of this VOD draws its chat activity on the range strip.
  const existingJobId =
    load.kind === "ready" ? load.info.existing_job_id : null;
  useEffect(() => {
    if (!existingJobId) return;
    let cancelled = false;
    getApiClient()
      .getResult(existingJobId)
      .then((result) => {
        if (!cancelled) setActivity(result.activity ?? null);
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

  const title =
    load.kind === "ready" ? (
      <h1 className="truncate">{load.info.title}</h1>
    ) : load.kind === "loading" ? (
      <Skeleton className="h-4 w-56 max-w-full" />
    ) : (
      <h1 className="truncate">New analysis</h1>
    );

  let content: ReactNode;
  if (load.kind === "loading" || (load.kind === "ready" && !draft)) {
    content = <SetupSkeleton />;
  } else if (load.kind === "failed") {
    content = (
      <div className="mx-auto w-full max-w-[35rem]">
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
    const { info, settings, capabilities } = load;
    const current = draft as SetupDraft;
    const profile: Profile = pickProfile(settings, profileId);
    const edited = !matchesProfile(current, profile, capabilities);
    const uploadLost = uploadKey !== null && upload === null;
    const uploadFailed =
      upload !== null &&
      (upload.status === "failed" || upload.status === "cancelled");
    const blockedReason = !hasOutput(current)
      ? "Turn on clips or the highlights video."
      : uploadLost
        ? "Attach the video file again or remove it."
        : uploadFailed
          ? "The video upload didn't finish. Retry it or remove the file."
          : null;
    const canSubmit = blockedReason === null;
    const set = (next: Partial<SetupDraft>) =>
      setDraft((d) => (d ? { ...d, ...next } : d));

    async function submit() {
      if (!canSubmit || phase.kind !== "idle") return;
      const seq = ++submitSeq.current;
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
        const { job } = await getApiClient().createJob(
          jobRequest({
            videoId: info.video_id,
            draft: current,
            durationS: info.duration_s,
            source,
          }),
        );
        if (seq !== submitSeq.current) return;
        markJustRequested(job.job_id);
        // The next visit to the start page begins with an empty form.
        noteAnalysisStarted();
        // A finished job came back (the same analysis was done before): open its results, and
        // say so there (`reused=1`), since a new layout or caption style isn't applied to the
        // clips it already has (the results page re-exports them).
        router.push(
          job.state === "done"
            ? `/jobs/${job.job_id}/results?reused=1`
            : `/library?highlight=${encodeURIComponent(job.job_id)}`,
        );
      } catch (error) {
        if (seq !== submitSeq.current) return;
        setPhase({ kind: "idle" });
        setSubmitError(
          error instanceof ApiRequestError
            ? error.error.message
            : NETWORK_MESSAGE,
        );
      }
    }

    // Keep the uploading label's percent current while the submit waits for the upload.
    const shownPhase: SubmitPhase =
      phase.kind === "uploading" && upload
        ? { kind: "uploading", percent: uploadPercent(upload) }
        : phase;

    content = (
      <>
        <div className="grid gap-6 min-[900px]:grid-cols-[minmax(0,35rem)_15rem] min-[900px]:justify-center min-[900px]:gap-10">
          <div className="flex min-w-0 flex-col gap-3">
            <section
              aria-label="Source"
              className="flex flex-col gap-4 rounded-large bg-surface-panel p-4"
            >
              <div className="grid gap-4 sm:grid-cols-[15rem_minmax(0,1fr)]">
                {/* As tall as the range column beside it (at least 16:9), so the two line up. */}
                <div className="relative aspect-video overflow-hidden rounded-control bg-surface-media sm:aspect-auto sm:h-full sm:min-h-[8.4375rem]">
                  {info.thumbnail_url ? (
                    // Twitch thumbnails are remote images.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={info.thumbnail_url}
                      alt=""
                      className="size-full object-cover"
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="block size-full bg-surface-control"
                    />
                  )}
                  <span className="absolute top-2 left-2 inline-flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-pill bg-black/65 py-0.5 pr-2 pl-0.5 text-2xs font-semibold text-white backdrop-blur-sm">
                    <Avatar
                      src={info.profile_image_url}
                      name={info.broadcaster_display_name}
                      size="xs"
                      decorative
                    />
                    <span className="truncate">
                      {info.broadcaster_display_name}
                    </span>
                  </span>
                  <MediaChip className="absolute bottom-2 left-2">
                    {formatBroadcastDate(info.created_at)}
                  </MediaChip>
                  <MediaChip className="absolute right-2 bottom-2">
                    {formatTime(info.duration_s)}
                  </MediaChip>
                </div>
                <div className="flex min-w-0 flex-col gap-2">
                  <div className="flex items-center gap-1">
                    <h2 className="text-sm font-medium text-ink-primary">
                      Range
                    </h2>
                    <InfoTip label="About the range">
                      Only this part of the VOD is analyzed. Drag the handles or
                      the selection, or type the times. It has to be at least a
                      minute.
                      {activity?.chat &&
                        " The amber area is chat activity from the last analysis."}
                    </InfoTip>
                  </div>
                  <RangeStrip
                    durationS={info.duration_s}
                    startS={current.rangeStartS}
                    endS={current.rangeEndS}
                    activity={activity}
                    disabled={!rangeEditable(info.duration_s)}
                    onStart={(s) =>
                      setDraft((d) =>
                        d ? withRangeStart(d, s, info.duration_s) : d,
                      )
                    }
                    onEnd={(s) =>
                      setDraft((d) =>
                        d ? withRangeEnd(d, s, info.duration_s) : d,
                      )
                    }
                    onMove={(s) =>
                      setDraft((d) =>
                        d ? withRangeMoved(d, s, info.duration_s) : d,
                      )
                    }
                  />
                  <LayoutPicker
                    layouts={capabilities.layouts}
                    value={current.layout}
                    disabled={!current.clips}
                    onChange={(layout) => set({ layout })}
                  />
                </div>
              </div>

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
            </section>

            <section
              aria-labelledby="outputs-heading"
              className="flex flex-col rounded-large bg-surface-panel p-2"
            >
              <h2
                id="outputs-heading"
                className="px-2 pt-2 text-xs font-medium text-ink-tertiary"
              >
                Outputs
              </h2>
              <OutputRow
                icon={<ScissorsIcon />}
                title="Clips"
                checked={current.clips}
                onCheckedChange={(clips) => set({ clips })}
              >
                <Menu
                  label="Clip length"
                  align="start"
                  trigger={(props) => (
                    <button
                      type="button"
                      {...props}
                      className="-ml-2 inline-flex h-7 items-center gap-1 rounded-pill px-2 text-sm text-ink-secondary transition-colors hover:bg-surface-control hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring aria-expanded:bg-surface-control"
                    >
                      Clip length:
                      <span className="font-medium text-ink-primary">
                        {clipLengthLabel(current.clipLength)}
                      </span>
                      <ChevronDownIcon className="size-3.5" />
                    </button>
                  )}
                >
                  {CLIP_LENGTH_ORDER.map((length) => (
                    <MenuItem
                      key={length}
                      checked={current.clipLength === length}
                      onSelect={() => set({ clipLength: length })}
                    >
                      {clipLengthLabel(length)}
                    </MenuItem>
                  ))}
                </Menu>
              </OutputRow>
              <OutputRow
                icon={<CaptionsIcon />}
                title="Captions"
                info={
                  !capabilities.captionsAvailable && (
                    <InfoTip label="Why captions are off">
                      This server can&apos;t burn in captions. Install the
                      captions extra (uv sync --extra captions) and restart it
                      to turn them on.
                    </InfoTip>
                  )
                }
                checked={current.captions}
                disabled={!capabilities.captionsAvailable}
                onCheckedChange={(captions) => set({ captions })}
              >
                <ThumbPicker
                  label="Caption style"
                  aspect="3/4"
                  thumbClassName="w-[4.75rem]"
                  value={current.captionStyle}
                  onChange={(captionStyle) => set({ captionStyle })}
                  options={capabilities.captionStyles.map((style) => ({
                    value: style,
                    label: CAPTION_STYLE_LABELS[style],
                    thumb: <CaptionStyleThumb style={style} />,
                  }))}
                />
              </OutputRow>
              <OutputRow
                icon={<FilmIcon />}
                title="Highlights video"
                info={
                  <InfoTip label="About the highlights video">
                    One 16:9 video that joins the top moments, to watch or
                    share.
                  </InfoTip>
                }
                checked={current.highlights}
                onCheckedChange={(highlights) => set({ highlights })}
              />
            </section>
          </div>

          <SetupSummary
            profiles={settings.profiles}
            profile={profile}
            edited={edited}
            draft={current}
            phase={shownPhase}
            canSubmit={canSubmit}
            blockedReason={blockedReason}
            error={submitError}
            existingJobId={info.existing_job_id}
            onProfile={(id) => {
              setProfileId(id);
              setDraft((d) =>
                d
                  ? applyProfile(d, pickProfile(settings, id), capabilities)
                  : d,
              );
            }}
            onSubmit={() => void submit()}
          />
        </div>
        <MobileSubmitBar
          profile={profile}
          draft={current}
          phase={shownPhase}
          canSubmit={canSubmit}
          blockedReason={blockedReason}
          error={submitError}
          onSubmit={() => void submit()}
        />
      </>
    );
  }

  return (
    <>
      <FocusTopBar back={{ href: "/", label: "Back" }} title={title} />
      <main
        id="main-content"
        tabIndex={-1}
        className="w-full flex-1 px-4 pt-4 pb-28 focus:outline-none min-[900px]:pb-12 sm:px-6 sm:pt-6"
      >
        {content}
      </main>
    </>
  );
}
