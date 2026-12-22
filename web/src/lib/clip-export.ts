import type { Export, Progress } from "@/lib/api/types";

/** Where a frame of a moment can be grabbed: its preview video and the time in that file. */
export interface PreviewFrame {
  url: string;
  atS: number;
}

/**
 * What the results screen knows about one moment's vertical clip. `idle`: not rendered, and
 * nothing renders it until the user asks (a job that made no clips, § 6.1a); `preview` is a
 * frame for its cover, once the moment's preview media is known.
 */
export type ClipExport =
  | { kind: "pending" }
  | { kind: "idle"; preview: PreviewFrame | null }
  | { kind: "export"; export: Export; url: string | null }
  | { kind: "unavailable"; message: string }
  | { kind: "error"; message: string };

export const PENDING_CLIP: ClipExport = { kind: "pending" };

/** Whether the clip has a finished file to play and download. */
export function isClipReady(
  clip: ClipExport | undefined,
): clip is { kind: "export"; export: Export; url: string } {
  return (
    clip?.kind === "export" && clip.export.state === "done" && clip.url !== null
  );
}

/** Whether the clip is still on its way (requested, queued or rendering). */
export function isClipWorking(clip: ClipExport | undefined): boolean {
  if (!clip || clip.kind === "pending") return true;
  return (
    clip.kind === "export" &&
    (clip.export.state === "queued" || clip.export.state === "running")
  );
}

/**
 * Why a finished clip doesn't look exactly as asked, or `null`: the server's `layout_note`, e.g.
 * no facecam was found for a split layout, or the analysis's layout or caption style isn't
 * offered any more (§ 6.1a, § 6.2).
 */
export function clipLayoutNote(clip: ClipExport | undefined): string | null {
  if (clip?.kind !== "export" || clip.export.state !== "done") return null;
  return clip.export.layout_note ?? null;
}

/** The failure message of a clip that couldn't be rendered, or `null`. */
export function clipFailure(clip: ClipExport | undefined): string | null {
  if (clip?.kind === "error") return clip.message;
  if (clip?.kind === "export" && clip.export.state === "failed") {
    return clip.export.error?.message ?? "Rendering failed.";
  }
  return null;
}

function percent(fraction: number): number {
  return Math.round(Math.min(100, Math.max(0, fraction * 100)));
}

/**
 * How far along a render is, 0–100, or `null` when it can't be told: the server's estimate
 * (`overall_fraction`) when it has one, else the finished stages plus the current one's
 * measured share.
 */
export function renderPercent(progress: Progress | null): number | null {
  if (!progress) return null;
  const overall = progress.overall_fraction;
  if (typeof overall === "number" && Number.isFinite(overall)) {
    return percent(overall);
  }
  if (!(progress.stage_count > 0) || !(progress.stage_index > 0)) return null;
  const fraction =
    typeof progress.stage_fraction === "number" &&
    Number.isFinite(progress.stage_fraction)
      ? Math.min(1, Math.max(0, progress.stage_fraction))
      : 0;
  const done = Math.max(0, progress.stage_index - 1) + fraction;
  return percent(done / progress.stage_count);
}

/**
 * Whether two clip states would show the same thing. Export polls bring back a new object every
 * 2 s even when nothing changed; keeping the old one lets React skip the re-render (#241).
 */
export function sameClipExport(
  current: ClipExport | undefined,
  next: ClipExport,
): boolean {
  if (current === undefined) return false;
  if (current === next) return true;
  switch (next.kind) {
    case "pending":
      return current.kind === "pending";
    case "idle":
      return (
        current.kind === "idle" &&
        current.preview?.url === next.preview?.url &&
        current.preview?.atS === next.preview?.atS
      );
    case "unavailable":
    case "error":
      return current.kind === next.kind && current.message === next.message;
    case "export":
      return (
        current.kind === "export" &&
        current.url === next.url &&
        JSON.stringify(current.export) === JSON.stringify(next.export)
      );
  }
}
