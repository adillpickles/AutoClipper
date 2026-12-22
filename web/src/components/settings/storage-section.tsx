"use client";

import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { InfoTip } from "@/components/ui/info-tip";
import { getApiClient, requestErrorMessage } from "@/lib/api/client";
import type {
  StorageCleanupResult,
  StorageGroup,
  StorageTarget,
  StorageUsage,
  StorageVod,
} from "@/lib/api/types";
import { formatBytes } from "@/lib/format";

const LABELS: Record<StorageGroup["id"], string> = {
  source_media: "Downloaded videos and audio",
  uploads: "Videos you added",
  renders: "Rendered clips and highlights",
  working: "Working files and caches",
  kept: "Analysis results and app data",
  output_folder: "Copies in your output folder",
};

/** How often sizes are read again while something is running or the last read failed. */
const REFRESH_MS = 5000;

type DialogState =
  { kind: "group"; target: StorageTarget } | { kind: "vod"; vod: StorageVod };

function groupSize(group: StorageGroup): string | null {
  if (!group.deletable && group.bytes === 0) return null;
  return formatBytes(group.bytes);
}

function ConfirmDialog({
  dialog,
  usage,
  onClose,
  onDone,
}: {
  dialog: DialogState;
  usage: StorageUsage;
  onClose: () => void;
  onDone: (result: StorageCleanupResult) => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  const target: StorageTarget =
    dialog.kind === "group" ? dialog.target : "source_media";
  const group = usage.groups.find((g) => g.id === target);
  const size =
    dialog.kind === "group"
      ? formatBytes(group?.bytes ?? 0)
      : formatBytes(dialog.vod.bytes);
  const label =
    dialog.kind === "vod" ? (dialog.vod.title ?? dialog.vod.video_id) : null;
  const youtube =
    dialog.kind === "vod" && dialog.vod.video_id.startsWith("yt-");

  let title: string;
  let body: string;
  let confirm: string;
  if (dialog.kind === "vod") {
    title = `Delete downloaded media for “${label}”?`;
    body = youtube
      ? `Frees ${size}. Results and finished clips stay. To preview or export it again, re-analyze the video.`
      : `Frees ${size}. Results and finished clips stay. New exports download it again, which only works while the stream is still on Twitch.`;
    confirm = "Delete media";
  } else if (target === "source_media") {
    title = "Delete downloaded videos and audio?";
    body = `Frees ${size}. Results and finished clips stay. New exports download a stream again, which only works while it’s still on Twitch. YouTube videos need a re-analyze first.`;
    confirm = "Delete videos and audio";
  } else if (target === "uploads") {
    title = "Delete the videos you added?";
    body = `Frees ${size}. Your original files, results and finished clips stay. To preview or export from one of these videos again, you’ll need to add it and analyze it again.`;
    confirm = "Delete videos";
  } else if (target === "renders") {
    title = "Delete rendered clips and highlights?";
    const copies = usage.groups.find((g) => g.id === "output_folder");
    body = `Frees ${size}. This includes clips kept from analyses you deleted. ${
      copies && copies.bytes > 0
        ? "Copies in your output folder stay."
        : "You have no copies in an output folder, so these are the only ones."
    } Opening an analysis makes its clips again.`;
    confirm = "Delete clips and highlights";
  } else {
    title = "Clear working files and caches?";
    body = `Frees ${size}. These are made again when needed. Results, clips and settings stay.`;
    confirm = "Clear working files";
  }
  const pendingLabel = target === "working" ? "Clearing…" : "Deleting…";
  const request =
    dialog.kind === "vod"
      ? { target: "source_media" as const, video_id: dialog.vod.video_id }
      : { target };

  async function run() {
    setWorking(true);
    setError("");
    try {
      const result = await getApiClient().cleanupStorage(request);
      onDone(result);
    } catch (reason) {
      setError(requestErrorMessage(reason));
    } finally {
      setWorking(false);
    }
  }

  return (
    <Dialog
      labelledBy={titleId}
      describedBy={descriptionId}
      onClose={() => {
        if (!working) onClose();
      }}
      initialFocus={cancelRef}
    >
      <DialogHeader
        titleId={titleId}
        title={title}
        description={body}
        descriptionId={descriptionId}
        onClose={() => {
          if (!working) onClose();
        }}
      />
      <div className="flex flex-col gap-3 px-5 pt-2 pb-5 sm:px-6">
        {error && (
          <p role="alert" className="text-sm text-status-failed">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            ref={cancelRef}
            variant="secondary"
            disabled={working}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={working}
            onClick={() => void run()}
          >
            {working ? pendingLabel : confirm}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * Settings → Storage (contract § 9.13): disk use by group, per-VOD downloaded source
 * sizes, free space and cleanup actions with one confirmation dialog each. The output
 * folder, analysis results, settings and tools are never offered for deletion.
 */
export function StorageSection({
  initial,
  mock,
}: {
  /**
   * The sizes as the page loaded them; "checking" until a slow disk answers, "failed" when they
   * couldn't be read (tried again here).
   */
  initial: StorageUsage | "checking" | "failed" | null;
  /** Browser mock mode: no files to measure; show the backend note only. */
  mock: boolean;
}) {
  const headingId = useId();
  const [usage, setUsage] = useState(initial);
  // The page loads the sizes again each time it's shown: show those instead of the old ones.
  const [loaded, setLoaded] = useState(initial);
  if (initial !== loaded) {
    setLoaded(initial);
    setUsage(initial);
  }
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [status, setStatus] = useState<{ text: string } | null>(null);
  const statusRef = useRef<HTMLParagraphElement | null>(null);
  // The button that opened the dialog is gone once its row is empty: keep the keyboard's place.
  useEffect(() => {
    if (status) statusRef.current?.focus();
  }, [status]);

  // While a job or render runs (or the sizes couldn't be read), look again until it's over.
  const waiting =
    !mock &&
    usage !== "checking" &&
    (usage === "failed" ||
      (usage !== null && (usage.busy || usage.vods.some((v) => v.in_use))));
  useEffect(() => {
    if (!waiting) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      timer = setTimeout(() => {
        getApiClient()
          .getStorage()
          .then((next) => {
            if (!cancelled) setUsage(next);
          })
          .catch(() => undefined)
          .finally(() => {
            if (!cancelled) again();
          });
      }, REFRESH_MS);
    };
    again();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [waiting]);

  const heading = (
    <div className="flex min-h-6 items-center gap-1">
      <h2 id={headingId} className="text-title font-semibold text-ink-primary">
        Storage
      </h2>
      <InfoTip label="About storage">
        Downloads, renders and working files AutoClipper keeps on this computer.
        Files in your output folder, Twitch keys, tools and analysis results
        aren’t deleted here.
      </InfoTip>
    </div>
  );

  if (mock || usage === null) {
    return (
      <section
        aria-labelledby={headingId}
        className="flex max-w-3xl flex-col gap-3"
        data-testid="storage-section"
      >
        {heading}
        <p className="text-sm text-ink-secondary">
          Connect to the local backend to see and free up disk space.
        </p>
      </section>
    );
  }

  if (usage === "checking" || usage === "failed") {
    return (
      <section
        aria-labelledby={headingId}
        className="flex max-w-3xl flex-col gap-3"
        data-testid="storage-section"
      >
        {heading}
        <p className="text-sm text-ink-secondary">
          {usage === "checking"
            ? "Checking how much space is used…"
            : "Couldn’t read how much space is used. Trying again…"}
        </p>
      </section>
    );
  }

  const groups = usage.groups;
  const sourceGroup = groups.find((g) => g.id === "source_media");
  const deletable = groups.filter((g) => g.deletable);
  const kept = groups.filter((g) => !g.deletable && g.bytes > 0);

  function done(result: StorageCleanupResult) {
    setUsage(result.usage);
    setDialog(null);
    let text = `Freed ${formatBytes(result.freed_bytes)}.`;
    if (result.failed_files > 0) {
      text += ` ${result.failed_files} ${result.failed_files === 1 ? "file" : "files"} couldn’t be removed. Close anything using them and try again.`;
    }
    setStatus({ text });
  }

  return (
    <section
      aria-labelledby={headingId}
      className="flex max-w-3xl flex-col gap-4"
      data-testid="storage-section"
    >
      {heading}
      {usage.busy && (
        <p className="text-sm text-ink-secondary">
          A job or render is running. Wait for it to finish to free space.
        </p>
      )}
      <div className="flex flex-col gap-2">
        {deletable.map((group) => (
          <div
            key={group.id}
            className="flex min-h-13 items-center gap-x-4 rounded-card border border-border-subtle px-4 py-2"
          >
            <span className="min-w-0 flex-1 text-sm font-medium text-ink-primary">
              {LABELS[group.id]}
            </span>
            <span className="shrink-0 text-sm text-ink-secondary tabular-nums">
              {groupSize(group)}
            </span>
            {group.bytes > 0 && (
              <Button
                variant="secondary"
                size="sm"
                className="shrink-0"
                disabled={usage.busy}
                aria-label={`Delete ${LABELS[group.id].toLowerCase()}`}
                onClick={() =>
                  setDialog({
                    kind: "group",
                    target: group.id as StorageTarget,
                  })
                }
              >
                Delete…
              </Button>
            )}
          </div>
        ))}
      </div>
      {sourceGroup?.deletable && usage.vods.length > 0 && (
        <details className="rounded-card border border-border-subtle px-4 py-3">
          <summary className="cursor-pointer text-sm font-medium text-ink-primary">
            Delete one video’s downloads
          </summary>
          <ul className="mt-3 flex flex-col gap-2">
            {usage.vods.map((vod) => {
              const name = vod.title ?? vod.video_id;
              return (
                <li
                  key={vod.video_id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm wrap-anywhere text-ink-primary">
                      {name}
                    </span>
                    {vod.channel && (
                      <span className="block text-2xs text-ink-secondary">
                        {vod.channel}
                      </span>
                    )}
                  </span>
                  <span className="text-sm text-ink-secondary tabular-nums">
                    {formatBytes(vod.bytes)}
                  </span>
                  {vod.in_use && (
                    <span className="text-2xs text-ink-tertiary">In use</span>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={vod.in_use}
                    aria-label={`Delete downloaded media for ${name}`}
                    onClick={() => setDialog({ kind: "vod", vod })}
                  >
                    Delete
                  </Button>
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {kept.length > 0 && (
        <div className="flex flex-col">
          {kept.map((group) => (
            <div
              key={group.id}
              className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 py-1.5"
            >
              <span className="min-w-0 flex-1 text-sm text-ink-secondary">
                {LABELS[group.id]}
              </span>
              <span className="text-sm text-ink-secondary tabular-nums">
                {groupSize(group)}
              </span>
              <span className="text-2xs text-ink-tertiary">Kept</span>
            </div>
          ))}
        </div>
      )}
      {usage.free_bytes !== null && (
        <p className="text-sm text-ink-secondary">
          Free space on this drive:{" "}
          <span className="tabular-nums">{formatBytes(usage.free_bytes)}</span>
        </p>
      )}
      <div role="status" className="text-sm empty:hidden">
        {status && (
          <p
            ref={statusRef}
            tabIndex={-1}
            className="text-ink-secondary outline-none"
          >
            {status.text}
          </p>
        )}
      </div>
      {dialog !== null && (
        <ConfirmDialog
          dialog={dialog}
          usage={usage}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
    </section>
  );
}
