"use client";

import { MEDIA_FOCUS_RING } from "@/components/ui/button";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import { ProgressPill } from "@/components/ui/progress-pill";
import { Tooltip } from "@/components/ui/tooltip";
import type { ChannelVod } from "@/lib/api/types";
import { isYouTubeVideoId } from "@/lib/api/vod";
import { formatBroadcastDate, formatTime, formatTimeAgo } from "@/lib/format";

import { WandIcon } from "./icons";
import { isSelectable, vodHref, type VodTileState } from "./vod-state";

/** The "New" mark on a VOD published since the last visit. */
function NewMark() {
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded-pill bg-accent px-1.5 text-2xs font-semibold text-accent-ink">
      New
    </span>
  );
}

function stateText(state: VodTileState, isNew: boolean): string {
  const parts: string[] = [];
  if (isNew) parts.push("new");
  switch (state.kind) {
    case "analyzed":
      parts.push("processed");
      break;
    case "queued":
      parts.push("queued");
      break;
    case "running":
      parts.push("processing");
      break;
    case "failed":
      parts.push("processing failed");
      break;
    default:
      parts.push("not processed");
      break;
  }
  return `, ${parts.join(", ")}`;
}

/** "Nov 28, 2026 · 10 clips", or "3 weeks ago · Live stream" on YouTube. */
function metaLine(vod: ChannelVod, state: VodTileState): string {
  const parts: string[] = [];
  if (vod.created_at !== null) {
    parts.push(
      vod.created_at_estimated
        ? formatTimeAgo(vod.created_at)
        : formatBroadcastDate(vod.created_at),
    );
  }
  if (vod.was_live && isYouTubeVideoId(vod.video_id)) parts.push("Live stream");
  if (state.kind === "analyzed" && state.clips !== null) {
    parts.push(`${state.clips} ${state.clips === 1 ? "clip" : "clips"}`);
  }
  return parts.join(" · ");
}

/**
 * The round button over a VOD that isn't processed: queue it now with the default profile. On a
 * mouse it shows when the tile is hovered or the button is focused; on a touch screen always.
 */
function ProcessButton({
  title,
  profileName,
  onProcess,
}: {
  title: string;
  profileName: string | null;
  onProcess: () => void;
}) {
  const tip = profileName
    ? `Process now with ${profileName}`
    : "Process now with your default profile";
  return (
    <Tooltip content={tip}>
      <button
        type="button"
        aria-label={`Process ${title}`}
        onClick={onProcess}
        className={`relative z-[2] inline-flex size-14 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm transition-[opacity,transform,background-color,color] duration-200 ease-out hover:bg-accent hover:text-accent-ink focus-visible:opacity-100 motion-safe:hover:scale-105 pointer-fine:opacity-0 pointer-fine:group-hover/tile:opacity-100 ${MEDIA_FOCUS_RING}`}
      >
        <WandIcon className="size-6" />
      </button>
    </Tooltip>
  );
}

/**
 * One past broadcast or YouTube video: a 16:9 thumbnail with its length, the title and the date. Every tile leads
 * somewhere: a processed VOD opens its results (a green check, and its clip count once known),
 * a queued or running one its progress (a pill with the progress), a failed one why it failed,
 * and one with no job the setup page, with a round button over it that processes it at once
 * with the default profile (`onProcess`). A "New" mark flags VODs published since the last
 * visit. In select mode, VODs that can be queued get a checkbox, and a click anywhere on the
 * tile toggles it (the checkbox is the tile's only tab stop); the others don't open.
 */
export function VodTile({
  vod,
  state,
  isNew,
  selectMode,
  selected,
  onSelectedChange,
  onProcess,
  starting = false,
  profileName = null,
  className = "",
}: {
  vod: ChannelVod;
  state: VodTileState;
  isNew: boolean;
  selectMode: boolean;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
  /** Queue this VOD now (offered while it has no job). */
  onProcess?: () => void;
  /** Its request is on the way. */
  starting?: boolean;
  /** The default profile's name, for the process button's tooltip. */
  profileName?: string | null;
  className?: string;
}) {
  const selectable = selectMode && isSelectable(state);
  const canProcess =
    !selectMode &&
    !starting &&
    onProcess !== undefined &&
    state.kind === "idle";
  const center = starting ? (
    <ProgressPill state="running" percent={null} />
  ) : state.kind === "running" ? (
    <ProgressPill
      state="running"
      percent={state.percent}
      etaS={state.etaS}
      label={state.stepLabel ?? undefined}
    />
  ) : state.kind === "queued" ? (
    <ProgressPill state="queued" position={state.position} inLine />
  ) : state.kind === "failed" ? (
    <ProgressPill state="failed" label="Failed" />
  ) : canProcess ? (
    <ProcessButton
      title={vod.title}
      profileName={profileName}
      onProcess={onProcess}
    />
  ) : undefined;

  const topRight =
    isNew || state.kind === "analyzed" ? (
      <>
        {isNew && <NewMark />}
        {state.kind === "analyzed" && (
          <ProgressPill state="done" label="Processed" />
        )}
      </>
    ) : undefined;

  return (
    <div className={`relative min-w-0 ${className}`}>
      <MediaTile
        src={vod.thumbnail_url}
        title={
          <>
            {vod.title}
            <span className="sr-only">{stateText(state, isNew)}</span>
          </>
        }
        meta={metaLine(vod, state)}
        href={selectMode ? undefined : vodHref(vod, state)}
        overlays={{
          center,
          topRight,
          bottomRight: <MediaChip>{formatTime(vod.duration_s)}</MediaChip>,
        }}
        tint={state.kind === "failed" ? "failed" : undefined}
        dimmed={selectMode && !selectable}
        highlighted={selectable && selected}
      />
      {selectable && (
        // The click layer: the whole tile is the checkbox's label.
        <label
          data-testid="vod-select-layer"
          className="absolute inset-0 z-[3] cursor-pointer rounded-card"
        >
          <span className="absolute top-2 left-2 inline-flex size-6 items-center justify-center rounded-control bg-black/60 backdrop-blur-sm has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-focus-ring-media">
            <input
              type="checkbox"
              aria-label={`Select ${vod.title}`}
              checked={selected}
              onChange={(event) => onSelectedChange(event.target.checked)}
              className="size-4 cursor-pointer focus-visible:outline-none"
            />
          </span>
        </label>
      )}
    </div>
  );
}
