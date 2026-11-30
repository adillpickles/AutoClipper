"use client";

import Link from "next/link";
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

import { Button, FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  ChevronRightIcon,
  CloseIcon,
  FileVideoIcon,
  PlusIcon,
  UploadIcon,
} from "@/components/ui/icons";
import { Menu, MenuItem } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/progress";
import { parseChannel } from "@/lib/api/channel";
import { ApiRequestError } from "@/lib/api/client";
import type { ProfileSettings } from "@/lib/api/types";
import {
  hasSupportedVideoExtension,
  looksAbsolute,
  parseVod,
  VIDEO_FILE_ACCEPT,
  vodInputMessage,
} from "@/lib/api/vod";
import { loadProfiles, pickProfile } from "@/lib/profiles";
import {
  canRetryUpload,
  removeUpload,
  retryUpload,
  startUpload,
  useUpload,
} from "@/lib/upload-store";
import { useAnalysesStarted } from "@/lib/start-session";
import { trackChannelHref } from "@/lib/tracked-channels";
import { LINK_ERROR_CODES, lookupVod } from "@/lib/vod-lookup";

import { AttachedFile } from "./attached-file";
import { PresetRow } from "./preset-row";

const UNSUPPORTED_FILE_MESSAGE =
  "That isn't a video file. Use .mp4, .mkv, .ts, .mov, .webm, .flv or .avi.";
const EMPTY_FILE_MESSAGE = "That file is empty. Choose a complete video file.";
const PATH_MESSAGE =
  "Use the file's full path, like C:\\Videos\\vod.mp4 or /Users/you/Videos/vod.mp4.";

function hasFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/**
 * The start page: one link box for a Twitch VOD (a `+` menu attaches the video file by upload
 * or by its path on this computer, and the whole card takes a dropped file), the presets under
 * it, and Continue, which looks the VOD up and opens the setup page. An upload starts as soon
 * as the file is attached and keeps going on the setup page (`lib/upload-store.ts`).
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
  const vodId = useId();
  const errorId = useId();
  const pathId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const vodInputRef = useRef<HTMLInputElement | null>(null);
  // Bumped to ignore a lookup that finishes after the page was left or the link edited.
  const lookupSeq = useRef(0);
  const dragDepth = useRef(0);

  const [vod, setVod] = useState("");
  const [vodError, setVodError] = useState<string | null>(null);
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
  const channelLogin =
    vodError !== null && parseVod(vod) === null ? parseChannel(vod) : null;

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

  function attach(file: File) {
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
    vodInputRef.current?.focus();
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
    vodInputRef.current?.focus();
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
    const message = vodInputMessage(vod);
    const videoId = parseVod(vod);
    const trimmedPath = path.trim();
    const badPath =
      pathMode && trimmedPath !== "" && !looksAbsolute(trimmedPath);
    setVodError(message);
    setPathError(badPath ? PATH_MESSAGE : null);
    if (message || videoId === null) {
      vodInputRef.current?.focus();
      return;
    }
    if (badPath) {
      pathInputRef.current?.focus();
      return;
    }

    const params = new URLSearchParams({ vod: videoId });
    const profile = settings ? pickProfile(settings, profileId) : null;
    if (profile) params.set("profile", profile.profile_id);
    if (activeUploadKey) params.set("upload", activeUploadKey);
    else if (pathMode && trimmedPath) params.set("path", trimmedPath);
    const target = `/new?${params.toString()}`;

    const seq = ++lookupSeq.current;
    setLooking(true);
    try {
      await lookupVod(videoId);
    } catch (error) {
      if (seq !== lookupSeq.current) return;
      // A wrong link stays here; anything else (credentials, Twitch, the server) is explained
      // on the setup page, which can retry.
      if (
        error instanceof ApiRequestError &&
        LINK_ERROR_CODES.has(error.error.code)
      ) {
        setLooking(false);
        setVodError(error.error.message);
        vodInputRef.current?.focus();
        return;
      }
    }
    if (seq !== lookupSeq.current) return;
    router.push(target);
  }

  const describedBy = [vodError || fileError ? errorId : null]
    .filter(Boolean)
    .join(" ");

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label="Analyze a VOD"
      className="w-full max-w-[45rem]"
    >
      <div
        data-testid="vod-dropzone"
        data-dragging={dragging ? "true" : "false"}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="relative flex flex-col gap-5 rounded-large border border-border-subtle bg-surface-sidebar p-4 sm:gap-6 sm:px-10 sm:py-9"
      >
        <div className="mx-auto flex w-full max-w-[36rem] flex-col gap-2">
          <div
            className={`flex flex-col rounded-large border bg-surface-control transition-colors duration-150 focus-within:border-accent ${
              vodError ? "border-status-failed" : "border-border-strong"
            }`}
          >
            <div className="flex h-14 items-center gap-1.5 pr-2 pl-2">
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
                <MenuItem
                  icon={<UploadIcon />}
                  onSelect={() => fileInputRef.current?.click()}
                >
                  Upload video file…
                </MenuItem>
                <MenuItem icon={<FileVideoIcon />} onSelect={choosePath}>
                  Use a file path on this computer…
                </MenuItem>
              </Menu>
              {/* On phones a shorter placeholder, in CSS so the prerendered page has it too. */}
              <div className="relative flex h-full min-w-0 flex-1">
                <input
                  ref={vodInputRef}
                  id={vodId}
                  name="vod"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Twitch VOD link"
                  aria-invalid={vodError !== null}
                  aria-describedby={describedBy || undefined}
                  placeholder="Paste a Twitch VOD link"
                  value={vod}
                  onChange={(event) => {
                    setVod(event.target.value);
                    setVodError(null);
                    if (looking) {
                      lookupSeq.current += 1;
                      setLooking(false);
                    }
                  }}
                  className="peer h-full min-w-0 flex-1 bg-transparent px-1.5 text-label text-ink-primary outline-none placeholder:text-ink-tertiary max-sm:placeholder:text-transparent"
                />
                <span
                  aria-hidden="true"
                  data-testid="vod-placeholder-short"
                  className="pointer-events-none absolute inset-y-0 left-1.5 hidden items-center text-label text-ink-tertiary max-sm:peer-placeholder-shown:flex"
                >
                  Twitch VOD link
                </span>
              </div>
              <Button
                type="submit"
                size="lg"
                disabled={vod.trim() === "" || looking}
                aria-busy={looking || undefined}
                className="shrink-0 disabled:text-primary-ink/40 disabled:opacity-100"
              >
                {looking && <Spinner className="size-4" />}
                Continue
              </Button>
            </div>
            {upload && activeUploadKey && (
              <div className="px-2 pb-2">
                <AttachedFile
                  entry={upload}
                  canRetry={canRetryUpload(activeUploadKey)}
                  onRetry={() => retryUpload(activeUploadKey)}
                  onRemove={detach}
                />
              </div>
            )}
            {pathMode && (
              <div className="flex items-center gap-2 px-2 pb-2">
                <div
                  className={`flex min-w-0 flex-1 items-center gap-2 rounded-control bg-surface-elevated pl-2.5 ${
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
                    placeholder="C:\Videos\vod.mp4 or /Users/you/vod.mp4"
                    value={path}
                    onChange={(event) => {
                      setPath(event.target.value);
                      setPathError(null);
                    }}
                    className="h-9 min-w-0 flex-1 bg-transparent pr-2 text-sm text-ink-primary tabular-nums outline-none placeholder:text-ink-tertiary"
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
          </div>

          {(vodError || fileError) && (
            <p
              id={errorId}
              role="alert"
              className="px-2 text-sm text-status-failed"
            >
              {vodError ?? fileError}
            </p>
          )}
          {pathError && (
            <p
              id={`${pathId}-error`}
              role="alert"
              className="px-2 text-sm text-status-failed"
            >
              {pathError}
            </p>
          )}
          {channelLogin && (
            <Link
              href={trackChannelHref(channelLogin)}
              className={`inline-flex items-center gap-0.5 self-start rounded-pill px-2 text-sm text-ink-secondary transition-colors hover:text-ink-primary ${FOCUS_RING}`}
            >
              Pick from {channelLogin}&apos;s VODs in Channels
              <ChevronRightIcon className="size-3.5" />
            </Link>
          )}
        </div>

        <div className="mx-auto w-full max-w-[36rem]">
          <PresetRow
            profiles={settings?.profiles ?? null}
            value={
              settings ? pickProfile(settings, profileId).profile_id : null
            }
            onChange={setProfileId}
            disabled={looking}
          />
        </div>

        <input
          ref={fileInputRef}
          type="file"
          tabIndex={-1}
          accept={VIDEO_FILE_ACCEPT}
          aria-label="Choose a VOD video file"
          onChange={handleFileChange}
          className="sr-only"
        />

        {dragging && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-large border-2 border-dashed border-accent bg-surface-sidebar/95 text-ink-primary motion-safe:animate-pop-in"
          >
            <UploadIcon className="size-6 text-accent" />
            <p className="text-label font-medium">Drop video file</p>
          </div>
        )}
      </div>
    </form>
  );
}
