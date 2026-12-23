"use client";

import { useRouter } from "next/navigation";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  ChannelsIcon,
  CloseIcon,
  FileVideoIcon,
  PlusIcon,
  UploadIcon,
} from "@/components/ui/icons";
import { Menu, MenuItem } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/progress";
import { Tooltip } from "@/components/ui/tooltip";
import { channelText } from "@/lib/api/channel";
import { ApiRequestError } from "@/lib/api/client";
import type { ProfileSettings } from "@/lib/api/types";
import {
  hasSupportedVideoExtension,
  looksAbsolute,
  VIDEO_FILE_ACCEPT,
} from "@/lib/api/vod";
import { LINK_FOCUS_EVENT, takeLinkFocus } from "@/lib/link-focus";
import { loadProfiles, pickProfile } from "@/lib/profiles";
import { useAnalysesStarted } from "@/lib/start-session";
import { trackChannelHref } from "@/lib/tracked-channels";
import {
  canRetryUpload,
  removeUpload,
  retryUpload,
  startUpload,
  useUpload,
} from "@/lib/upload-store";
import { blockInSample } from "@/lib/sample-mode";
import { LINK_ERROR_CODES, lookupVod } from "@/lib/vod-lookup";

import { AttachedFile } from "./attached-file";
import { ArrowRightIcon } from "./icons";
import { outputTone, toneStyle } from "./output-tone";
import { PresetRow } from "./preset-row";
import { parseTwitchLink, twitchLinkMessage } from "./twitch-link";

const UNSUPPORTED_FILE_MESSAGE =
  "That isn't a video file. Use .mp4, .mkv, .ts, .mov, .webm, .flv or .avi.";
const EMPTY_FILE_MESSAGE = "That file is empty. Choose a complete video file.";
const PATH_MESSAGE =
  "Use the file's full path, like C:\\Videos\\vod.mp4 or /Users/you/Movies/vod.mp4.";

function hasFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/**
 * The start page: one pill-shaped box for any Twitch link or YouTube video link, and what to make
 * under it. A VOD or video link (or ID) is looked up and continues to the setup page; a channel link (or login) opens the
 * Channels page and tracks it. A `+` in the box attaches the VOD's video file, by upload or by
 * its path on this computer, and the whole form takes a dropped file. An upload starts as soon
 * as the file is attached and keeps going on the setup page (`lib/upload-store.ts`).
 *
 * The chosen option's color tints the selector, the box's submit and the glow behind the page.
 *
 * Once an analysis has started from the setup page, the next visit starts from an empty form:
 * the form is keyed on the count of analyses started, so the last link and file don't carry
 * over into the next analysis. Going back from the setup page keeps them.
 */
export function StartComposer() {
  return <ComposerForm key={useAnalysesStarted()} />;
}

function ComposerForm() {
  const router = useRouter();
  const headingId = useId();
  const errorId = useId();
  const hintId = useId();
  const pathId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const linkInputRef = useRef<HTMLInputElement | null>(null);
  // Bumped to ignore a lookup that finishes after the page was left or the link edited.
  const lookupSeq = useRef(0);
  const dragDepth = useRef(0);

  const [link, setLink] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [settings, setSettings] = useState<ProfileSettings | null>(null);
  /** The preset picked here; null (or one since deleted) means the default. */
  const [profileId, setProfileId] = useState<string | null>(null);
  const [uploadKey, setUploadKey] = useState<string | null>(null);
  const [pathMode, setPathMode] = useState(false);
  const [path, setPath] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);

  const upload = useUpload(uploadKey);
  // The setup page can remove the file; then the key no longer names an upload.
  const activeUploadKey = upload ? uploadKey : null;
  const parsed = parseTwitchLink(link);
  const channel = parsed?.kind === "channel" ? parsed.channel : null;
  const profile = settings ? pickProfile(settings, profileId) : null;
  const tone = outputTone(
    profile?.outputs ?? { clips: true, highlights: false },
  );

  useEffect(() => {
    let cancelled = false;
    // Runs again each time the page is shown (Next keeps it in a hidden <Activity>), so edits
    // made in Settings meanwhile show up. Until a preset is picked, the default is selected.
    void loadProfiles().then((loaded) => {
      if (!cancelled) setSettings(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // With cacheComponents, Next keeps a page it leaves in a hidden <Activity> and shows the same
  // instance on Back (#184). Cleanup runs when it's hidden: drop a pending lookup so the form
  // is usable again when it comes back. useLayoutEffect lands that before it's visible.
  useLayoutEffect(() => {
    return () => {
      lookupSeq.current += 1;
      setLooking(false);
      setDragging(false);
      dragDepth.current = 0;
    };
  }, []);

  // A back/forward cache restore shows the page without running effects again.
  useEffect(() => {
    function handlePageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      lookupSeq.current += 1;
      setLooking(false);
    }
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);

  useEffect(() => {
    if (pathMode) pathInputRef.current?.focus();
  }, [pathMode]);

  // "New" in the sidebar: focus the link box, whether this page was already showing or
  // opens (or shows again) because of it.
  useEffect(() => {
    function focusLink() {
      if (!takeLinkFocus()) return;
      const input = linkInputRef.current;
      input?.focus();
      input?.select();
    }
    focusLink();
    window.addEventListener(LINK_FOCUS_EVENT, focusLink);
    return () => window.removeEventListener(LINK_FOCUS_EVENT, focusLink);
  }, []);

  function attach(file: File) {
    if (blockInSample("analyze")) return;
    setFileError(null);
    if (file.size <= 0) {
      setFileError(EMPTY_FILE_MESSAGE);
      return;
    }
    if (!hasSupportedVideoExtension(file.name)) {
      setFileError(UNSUPPORTED_FILE_MESSAGE);
      return;
    }
    if (uploadKey) removeUpload(uploadKey);
    setPathMode(false);
    setPath("");
    setPathError(null);
    setUploadKey(startUpload(file));
  }

  function detach() {
    if (uploadKey) removeUpload(uploadKey);
    setUploadKey(null);
    setFileError(null);
    linkInputRef.current?.focus();
  }

  function choosePath() {
    if (uploadKey) removeUpload(uploadKey);
    setUploadKey(null);
    setFileError(null);
    setPathMode(true);
  }

  function closePath() {
    setPathMode(false);
    setPath("");
    setPathError(null);
    linkInputRef.current?.focus();
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file) attach(file);
    event.target.value = "";
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!hasFiles(event)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file && !looking) attach(file);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (looking) return;
    // Sample mode (#347): new analyses run in the app; the note says so.
    if (blockInSample("analyze")) return;
    const target = parseTwitchLink(link);
    setLinkError(twitchLinkMessage(link));
    if (target === null) {
      linkInputRef.current?.focus();
      return;
    }
    // A channel: track it on the Channels page (which drops `&track=1` once it has). The form
    // starts clean for the next visit: a file attached for a VOD has nothing to go with now.
    if (target.kind === "channel") {
      router.push(trackChannelHref(target.channel));
      if (uploadKey) removeUpload(uploadKey);
      setUploadKey(null);
      setFileError(null);
      setPathMode(false);
      setPath("");
      setPathError(null);
      setLink("");
      return;
    }

    const trimmedPath = path.trim();
    const badPath =
      pathMode && trimmedPath !== "" && !looksAbsolute(trimmedPath);
    setPathError(badPath ? PATH_MESSAGE : null);
    if (badPath) {
      pathInputRef.current?.focus();
      return;
    }

    const params = new URLSearchParams({ vod: target.videoId });
    if (profile) params.set("profile", profile.profile_id);
    if (activeUploadKey) params.set("upload", activeUploadKey);
    else if (pathMode && trimmedPath) params.set("path", trimmedPath);
    const href = `/new?${params.toString()}`;

    const seq = ++lookupSeq.current;
    setLooking(true);
    try {
      await lookupVod(target.videoId);
    } catch (error) {
      if (seq !== lookupSeq.current) return;
      // A wrong link stays here; anything else (credentials, Twitch, the server) is explained
      // on the setup page, which can retry.
      if (
        error instanceof ApiRequestError &&
        LINK_ERROR_CODES.has(error.error.code)
      ) {
        setLooking(false);
        setLinkError(error.error.message);
        linkInputRef.current?.focus();
        return;
      }
    }
    if (seq !== lookupSeq.current) return;
    router.push(href);
  }

  const message = linkError ?? fileError;
  const describedBy =
    [message ? errorId : null, channel ? hintId : null]
      .filter(Boolean)
      .join(" ") || undefined;
  const submitLabel = channel ? "Track channel" : "Continue";

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-labelledby={headingId}
      style={toneStyle(tone)}
      className="flex w-full flex-col items-center gap-7 sm:gap-8"
    >
      {/* The backdrop: a glow in the chosen option's color, behind the whole top of the page,
          reaching up behind the clear top bar to the window's edge. */}
      <div
        aria-hidden="true"
        data-testid="start-backdrop"
        data-tone={tone}
        className="option-backdrop pointer-events-none absolute inset-x-0 top-[calc(var(--app-topbar-h,3rem)*-1)] -z-10 h-[calc(38rem+var(--app-topbar-h,3rem))]"
      />

      <h1
        id={headingId}
        className="max-w-[20ch] text-center text-display font-semibold text-balance text-ink-primary"
      >
        Find the best moments in a stream or video
      </h1>

      <div
        data-testid="vod-dropzone"
        data-dragging={dragging ? "true" : "false"}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="relative flex w-full max-w-[46rem] flex-col items-center gap-2.5"
      >
        <div
          className={`flex h-14 w-full items-center gap-1 rounded-pill border bg-surface-panel/85 pr-1.5 pl-1.5 backdrop-blur-md transition-[border-color,box-shadow] duration-200 sm:h-16 sm:gap-2 sm:pr-2 sm:pl-2 ${
            linkError
              ? "border-status-failed"
              : "border-border-strong focus-within:border-[var(--tone)] focus-within:ring-4 focus-within:ring-[color-mix(in_oklab,var(--tone)_22%,transparent)]"
          }`}
        >
          <Menu
            label="Add a video file"
            align="start"
            trigger={(props) => (
              <IconButton
                {...props}
                label="Add a video file"
                tooltipSide="bottom"
                disabled={looking}
                size="lg"
              >
                <PlusIcon />
              </IconButton>
            )}
          >
            {/* Sample mode (#347): both need the app, so the note says so right away. */}
            <MenuItem
              icon={<UploadIcon />}
              onSelect={() => {
                if (!blockInSample("analyze")) fileInputRef.current?.click();
              }}
            >
              Upload video file…
            </MenuItem>
            <MenuItem
              icon={<FileVideoIcon />}
              onSelect={() => {
                if (!blockInSample("analyze")) choosePath();
              }}
            >
              Use a file path on this computer…
            </MenuItem>
          </Menu>
          {/* On phones a shorter placeholder, in CSS so the prerendered page has it too. */}
          <div className="relative flex h-full min-w-0 flex-1">
            <input
              ref={linkInputRef}
              name="link"
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              aria-label="Stream, video or channel link"
              aria-invalid={linkError !== null}
              aria-describedby={describedBy}
              placeholder="Paste a stream, video or channel link"
              value={link}
              onChange={(event) => {
                setLink(event.target.value);
                setLinkError(null);
                if (looking) {
                  lookupSeq.current += 1;
                  setLooking(false);
                }
              }}
              className="peer h-full min-w-0 flex-1 bg-transparent px-1.5 text-label text-ink-primary outline-none placeholder:text-ink-tertiary max-sm:placeholder:text-transparent sm:text-base"
            />
            <span
              aria-hidden="true"
              data-testid="vod-placeholder-short"
              className="pointer-events-none absolute inset-y-0 left-1.5 hidden items-center text-label text-ink-tertiary max-sm:peer-placeholder-shown:flex"
            >
              Stream, video or channel link
            </span>
          </div>
          <Tooltip content={submitLabel} side="bottom">
            <button
              type="submit"
              aria-label={submitLabel}
              disabled={link.trim() === "" || looking}
              aria-busy={looking || undefined}
              className={`inline-flex size-10 shrink-0 items-center justify-center rounded-pill bg-[var(--tone)] text-option-ink transition-[opacity,transform] duration-150 ease-out enabled:hover:scale-105 enabled:active:scale-95 disabled:cursor-not-allowed disabled:opacity-35 sm:size-12 ${FOCUS_RING}`}
            >
              {looking ? (
                <Spinner className="size-5" />
              ) : channel ? (
                <ChannelsIcon className="size-5" />
              ) : (
                <ArrowRightIcon className="size-5" />
              )}
            </button>
          </Tooltip>
        </div>

        {upload && activeUploadKey && (
          <AttachedFile
            entry={upload}
            canRetry={canRetryUpload(activeUploadKey)}
            onRetry={() => retryUpload(activeUploadKey)}
            onRemove={detach}
            className="w-full max-w-lg bg-surface-panel/85"
          />
        )}
        {pathMode && (
          <div className="flex w-full max-w-lg items-center gap-2">
            <div
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-pill bg-surface-panel/85 pl-3 ${
                pathError ? "outline outline-status-failed" : ""
              }`}
            >
              <FileVideoIcon className="size-4 text-ink-secondary" />
              <label htmlFor={pathId} className="sr-only">
                Video file path on this computer
              </label>
              <input
                ref={pathInputRef}
                id={pathId}
                name="video_path"
                type="text"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={pathError !== null}
                aria-describedby={pathError ? `${pathId}-error` : undefined}
                placeholder="e.g. C:\Videos\vod.mp4 or /Users/you/vod.mp4"
                value={path}
                onChange={(event) => {
                  setPath(event.target.value);
                  setPathError(null);
                }}
                className="h-9 min-w-0 flex-1 bg-transparent pr-3 text-sm text-ink-primary tabular-nums outline-none placeholder:text-ink-tertiary"
              />
            </div>
            <IconButton
              label="Don't use a file path"
              size="sm"
              onClick={closePath}
            >
              <CloseIcon />
            </IconButton>
          </div>
        )}

        {message && (
          <p
            id={errorId}
            role="alert"
            className="max-w-xl px-4 text-center text-sm text-pretty text-status-failed"
          >
            {message}
          </p>
        )}
        {pathError && (
          <p
            id={`${pathId}-error`}
            role="alert"
            className="max-w-xl px-4 text-center text-sm text-status-failed"
          >
            {pathError}
          </p>
        )}
        {channel && !message && (
          <p
            id={hintId}
            className="flex items-center gap-1.5 text-sm text-ink-secondary motion-safe:animate-rise-in"
          >
            <ChannelsIcon className="size-4 text-[var(--tone)]" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              Tracks {channelText(channel)} on the Channels page
            </span>
          </p>
        )}

        {dragging && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-14 items-center justify-center gap-2 rounded-pill border-2 border-dashed border-[var(--tone)] bg-surface-panel/95 text-ink-primary motion-safe:animate-pop-in sm:h-16"
          >
            <UploadIcon className="size-5 text-[var(--tone)]" />
            <p className="text-label font-medium">Drop video file</p>
          </div>
        )}
      </div>

      <PresetRow
        profiles={settings?.profiles ?? null}
        value={profile?.profile_id ?? null}
        onChange={setProfileId}
        disabled={looking}
      />

      <input
        ref={fileInputRef}
        type="file"
        tabIndex={-1}
        accept={VIDEO_FILE_ACCEPT}
        aria-label="Choose a VOD video file"
        onChange={handleFileChange}
        className="sr-only"
      />
    </form>
  );
}
