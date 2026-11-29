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
 * VODs that can be queued get a checkbox and the tile toggles it; the others don't open.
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
      onOpen={selectable ? () => onSelectedChange(!selected) : undefined}
      overlays={{
        center,
        topRight,
        bottomRight: <MediaChip>{formatTime(vod.duration_s)}</MediaChip>,
      }}
      selection={
        selectable
          ? {
              checked: selected,
              onCheckedChange: onSelectedChange,
              label: `Select ${vod.title}`,
            }
          : undefined
      }
      dimmed={state.kind === "analyzed" || (selectMode && !selectable)}
      highlighted={selectable && selected}
      className={className}
    />
  );
}
