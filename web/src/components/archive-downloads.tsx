"use client";

// The results toolbar's "Download ▾" menu (#170, #264): a job's finished clips or highlights
// videos as one ZIP each. The server is asked what the ZIP would hold first (§ 7.6), so what's
// left out can be said; the answer shows as one quiet line under the toolbar.

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { ChevronDownIcon, DownloadIcon } from "@/components/ui/icons";
import { Menu, MenuItem } from "@/components/ui/menu";
import { Tooltip } from "@/components/ui/tooltip";
import {
  ApiRequestError,
  getApiClient,
  SERVER_UNREACHABLE_MESSAGE,
} from "@/lib/api/client";
import type { ArchiveKind, ArchiveOmission } from "@/lib/api/types";
import { blockInSample } from "@/lib/sample-mode";
import { PHONE_QUERY, useMediaQuery } from "@/lib/use-media-query";

const REASONS: Record<ArchiveOmission["reason"], string> = {
  queued: "waiting to render",
  running: "still rendering",
  failed: "render failed",
  file_missing: "file no longer on disk",
};

const NOUNS: Record<ArchiveKind, [one: string, many: string]> = {
  clips: ["clip", "clips"],
  highlights: ["highlights video", "highlights videos"],
};

function count(n: number, kind: ArchiveKind): string {
  const [one, many] = NOUNS[kind];
  return `${n} ${n === 1 ? one : many}`;
}

function omissionLabel(item: ArchiveOmission): string {
  if (item.rank !== null) return `Clip ${item.rank}`;
  return item.candidate_id ? `Clip ${item.candidate_id}` : "Highlights video";
}

export interface ArchiveStatusLine {
  tone: "info" | "error";
  message: string;
  omitted: ArchiveOmission[];
}

/** Ask what a ZIP would hold, start it with a plain link, and say what happened. */
export function useArchiveDownloads(jobId: string) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ArchiveStatusLine | null>(null);

  async function download(kind: ArchiveKind) {
    // Sample mode (#347): no ZIPs without a server; the note points at each clip's download.
    if (blockInSample("download-all")) return;
    setBusy(true);
    setStatus(null);
    try {
      const client = getApiClient();
      const archive = await client.getArchiveStatus(jobId, kind);
      if (!archive.download_url) {
        setStatus({
          tone: "info",
          message:
            archive.omitted.length > 0
              ? `None of the ${NOUNS[kind][1]} have finished yet:`
              : `There are no ${NOUNS[kind][1]} to download yet.`,
          omitted: archive.omitted,
        });
        return;
      }
      // A plain link lets the browser write the ZIP to disk as it streams in.
      const link = document.createElement("a");
      link.href = client.resolveUrl(archive.download_url);
      link.download = archive.filename;
      link.click();
      setStatus({
        tone: "info",
        message:
          archive.omitted.length > 0
            ? `Downloading ${count(archive.ready_count, kind)}. Left out (listed in missing.txt):`
            : `Downloading ${count(archive.ready_count, kind)} as ${archive.filename}.`,
        omitted: archive.omitted,
      });
    } catch (error) {
      setStatus({
        tone: "error",
        message:
          error instanceof ApiRequestError
            ? error.error.message
            : SERVER_UNREACHABLE_MESSAGE,
        omitted: [],
      });
    } finally {
      setBusy(false);
    }
  }

  return { busy, status, download, clear: () => setStatus(null) };
}

/** "Download ▾": All clips (ZIP) and All highlights (ZIP). */
export function ArchiveDownloadMenu({
  busy,
  highlightsReady = true,
  onDownload,
}: {
  busy: boolean;
  /** Whether the job has a finished highlights video; its ZIP is off until it does. */
  highlightsReady?: boolean;
  onDownload: (kind: ArchiveKind) => void;
}) {
  // Icon-only with a tooltip on a phone, so the results toolbar fits.
  const phone = useMediaQuery(PHONE_QUERY);
  return (
    <Menu
      label="Download"
      trigger={(props) => (
        <Tooltip content="Download" disabled={!phone}>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            className="max-sm:w-8 max-sm:px-0"
            {...props}
          >
            <DownloadIcon />
            <span className="max-sm:sr-only">Download</span>
            <ChevronDownIcon className="size-3.5 text-ink-secondary max-sm:hidden" />
          </Button>
        </Tooltip>
      )}
    >
      <MenuItem onSelect={() => onDownload("clips")}>All clips (ZIP)</MenuItem>
      <MenuItem
        onSelect={() => onDownload("highlights")}
        disabled={!highlightsReady}
      >
        All highlights (ZIP)
      </MenuItem>
    </Menu>
  );
}

/** The answer to the last ZIP request, as one quiet line (never a banner). */
export function ArchiveStatusText({
  status,
}: {
  status: ArchiveStatusLine | null;
}) {
  return (
    <div
      role="status"
      className={`text-sm ${
        status?.tone === "error" ? "text-status-failed" : "text-ink-secondary"
      }`}
    >
      {status && (
        <p className="text-pretty wrap-anywhere">
          {status.message}
          {status.omitted.length > 0 && (
            <>
              {" "}
              {status.omitted
                .map(
                  (item) => `${omissionLabel(item)}: ${REASONS[item.reason]}`,
                )
                .join("; ")}
              .
            </>
          )}
        </p>
      )}
    </div>
  );
}
