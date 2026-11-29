"use client";

import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import { ProgressPill } from "@/components/ui/progress-pill";
import type { ChannelVod } from "@/lib/api/types";
import { formatBroadcastDate, formatTime } from "@/lib/format";

import { isSelectable, vodHref, type VodTileState } from "./vod-state";

/** The "New" mark on a VOD published since the last visit. */
function NewMark() {
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded-pill bg-black/70 px-1.5 text-2xs font-semibold text-white backdrop-blur-sm">
      <span aria-hidden="true" className="size-1.5 rounded-full bg-accent" />
      New
    </span>
  );
}

function stateText(state: VodTileState, isNew: boolean): string {
  const parts: string[] = [];
  if (isNew) parts.push("new");
  switch (state.kind) {
    case "analyzed":
      parts.push("analyzed");
      break;
    case "queued":
      parts.push("queued");
      break;
    case "running":
      parts.push("analyzing");
      break;
    case "failed":
      parts.push("analysis failed");
      break;
    default:
      break;
  }
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}

/**
 * One past broadcast: a 16:9 thumbnail with its length, the title and the date. Analyzed
 * VODs get a check badge, a dimmed cover and open their results; queued and running ones show
 * a progress pill and open the progress screen; the rest open the setup page. In select mode,
 * VODs that can be queued get a checkbox, and a click anywhere on the tile toggles it (the
 * checkbox is the tile's only tab stop); the others don't open.
 */
export function VodTile({
  vod,
  state,
  isNew,
  selectMode,
  selected,
  onSelectedChange,
  className = "",
}: {
  vod: ChannelVod;
  state: VodTileState;
  isNew: boolean;
  selectMode: boolean;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
  className?: string;
}) {
  const selectable = selectMode && isSelectable(state);
  const center =
    state.kind === "running" ? (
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
    ) : undefined;

  const topRight =
    isNew || state.kind === "analyzed" ? (
      <>
        {isNew && <NewMark />}
        {state.kind === "analyzed" && (
          <ProgressPill state="done" label="Analyzed" />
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
        meta={formatBroadcastDate(vod.created_at)}
        href={selectMode ? undefined : vodHref(vod, state)}
        overlays={{
          center,
          topRight,
          bottomRight: <MediaChip>{formatTime(vod.duration_s)}</MediaChip>,
        }}
        dimmed={state.kind === "analyzed" || (selectMode && !selectable)}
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
