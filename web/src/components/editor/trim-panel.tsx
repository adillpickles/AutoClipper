"use client";

// The editor's bottom region: playback and the trim controls (#31). The clip timeline (#272)
// replaces this whole component; the editor hands it the same state.

import { buttonClasses, FOCUS_RING } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { PauseIcon, PlayIcon } from "@/components/ui/icons";
import { formatTime } from "@/lib/format";
import {
  MIN_TRIM_DURATION_S,
  type TrimBounds,
  type TrimInterval,
} from "@/lib/trim";

const NUDGE_BUTTON = `h-8 rounded-control bg-surface-control px-2 text-xs font-semibold tabular-nums text-ink-primary transition-colors hover:bg-surface-elevated disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-surface-control ${FOCUS_RING}`;

const TIME_INPUT = `h-8 w-20 min-w-0 rounded-control border border-border-strong bg-surface-canvas px-2 text-center text-sm text-ink-primary tabular-nums outline-none focus-visible:border-accent disabled:cursor-not-allowed disabled:opacity-60`;

export interface TrimPanelProps {
  trim: TrimInterval;
  bounds: TrimBounds;
  startInput: string;
  endInput: string;
  onStartInput: (value: string) => void;
  onEndInput: (value: string) => void;
  onCommitStart: () => void;
  onCommitEnd: () => void;
  onNudge: (edge: "start" | "end", deltaS: number) => void;
  onSetFromPlayhead: (edge: "start" | "end") => void;
  /** Trim edits wait for the export limits (§ 5); `lockMessage` says why. */
  locked: boolean;
  lockMessage: string | null;
  statusId: string;
  validationError: string | null;
  /** The preview plays; playback controls show only then. */
  playable: boolean;
  playing: boolean;
  /** The playhead in VOD time. */
  playheadS: number;
  mediaStartS: number;
  mediaEndS: number;
  onTogglePlay: () => void;
  onSeek: (vodTimeS: number) => void;
}

function TrimField({
  edge,
  value,
  shownS,
  bounds,
  onInput,
  onCommit,
  onNudge,
  onSetFromPlayhead,
  playable,
  lockProps,
}: {
  edge: "start" | "end";
  value: string;
  shownS: number;
  bounds: TrimBounds;
  onInput: (value: string) => void;
  onCommit: () => void;
  onNudge: (deltaS: number) => void;
  onSetFromPlayhead: () => void;
  playable: boolean;
  lockProps: { disabled: boolean; "aria-describedby": string | undefined };
}) {
  const id = `trim-${edge}`;
  const name = edge === "start" ? "start" : "end";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium text-ink-secondary">
          {edge === "start" ? "Start" : "End"} (seconds)
        </label>
        <span className="text-xs text-ink-tertiary tabular-nums">
          {formatTime(shownS)}
        </span>
      </div>
      {/* Wraps on a phone, so "Set … to playhead" drops to its own line instead of widening
          the page. */}
      <div className="flex flex-wrap items-center gap-1">
        {[-5, -1].map((delta) => (
          <button
            key={delta}
            type="button"
            aria-label={`Move ${name} ${Math.abs(delta)} second${Math.abs(delta) === 1 ? "" : "s"} earlier`}
            onClick={() => onNudge(delta)}
            className={NUDGE_BUTTON}
            {...lockProps}
          >
            {delta}s
          </button>
        ))}
        <input
          id={id}
          type="number"
          step="any"
          min={bounds.minStartS}
          max={bounds.maxEndS}
          value={value}
          onChange={(event) => onInput(event.target.value)}
          onBlur={onCommit}
          onKeyDown={(event) => {
            if (event.key === "Enter") onCommit();
          }}
          className={TIME_INPUT}
          {...lockProps}
        />
        {[1, 5].map((delta) => (
          <button
            key={delta}
            type="button"
            aria-label={`Move ${name} ${delta} second${delta === 1 ? "" : "s"} later`}
            onClick={() => onNudge(delta)}
            className={NUDGE_BUTTON}
            {...lockProps}
          >
            +{delta}s
          </button>
        ))}
        {playable && (
          <button
            type="button"
            onClick={onSetFromPlayhead}
            className={buttonClasses({
              variant: "ghost",
              size: "sm",
              className: "sm:ml-1",
            })}
            {...lockProps}
          >
            Set {name} to playhead
          </button>
        )}
      </div>
    </div>
  );
}

export function TrimPanel(props: TrimPanelProps) {
  const {
    trim,
    bounds,
    locked,
    lockMessage,
    statusId,
    validationError,
    playable,
    playing,
    playheadS,
    mediaStartS,
    mediaEndS,
  } = props;
  const lockProps = {
    disabled: locked,
    "aria-describedby": locked ? statusId : undefined,
  };
  const selectionS = Math.max(0, trim.endS - trim.startS);
  const intoSelectionS = Math.min(
    selectionS,
    Math.max(0, playheadS - trim.startS),
  );

  return (
    <section
      aria-label="Trim"
      data-testid="editor-trim-region"
      className="flex flex-col gap-3 border-t border-border-subtle bg-surface-sidebar px-4 py-3 sm:px-5"
    >
      {playable && (
        <div className="flex items-center gap-3">
          <IconButton
            label={playing ? "Pause" : "Play selection"}
            variant="control"
            onClick={props.onTogglePlay}
          >
            {playing ? <PauseIcon /> : <PlayIcon />}
          </IconButton>
          <span className="text-sm text-ink-primary tabular-nums">
            {formatTime(intoSelectionS)}
            <span className="text-ink-tertiary">
              {" "}
              / {formatTime(selectionS)}
            </span>
          </span>
          <input
            type="range"
            aria-label="Playhead"
            min={mediaStartS}
            max={mediaEndS}
            step={0.1}
            value={Math.min(mediaEndS, Math.max(mediaStartS, playheadS))}
            onChange={(event) => props.onSeek(Number(event.target.value))}
            className={`h-1.5 min-w-0 flex-1 cursor-pointer accent-white ${FOCUS_RING}`}
          />
          <span className="hidden text-xs text-ink-tertiary tabular-nums sm:inline">
            Preview {formatTime(mediaStartS)}–{formatTime(mediaEndS)}
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <TrimField
          edge="start"
          value={props.startInput}
          shownS={trim.startS}
          bounds={bounds}
          onInput={props.onStartInput}
          onCommit={props.onCommitStart}
          onNudge={(delta) => props.onNudge("start", delta)}
          onSetFromPlayhead={() => props.onSetFromPlayhead("start")}
          playable={playable}
          lockProps={lockProps}
        />
        <TrimField
          edge="end"
          value={props.endInput}
          shownS={trim.endS}
          bounds={bounds}
          onInput={props.onEndInput}
          onCommit={props.onCommitEnd}
          onNudge={(delta) => props.onNudge("end", delta)}
          onSetFromPlayhead={() => props.onSetFromPlayhead("end")}
          playable={playable}
          lockProps={lockProps}
        />
        <div className="flex min-w-0 flex-col gap-1 pb-1.5 text-xs">
          <span className="text-ink-secondary tabular-nums">
            {formatTime(trim.startS)}–{formatTime(trim.endS)} (
            {selectionS.toFixed(1)}s)
          </span>
          {locked ? (
            <p id={statusId} role="status" className="text-ink-tertiary">
              {lockMessage}
            </p>
          ) : (
            <p className="text-ink-tertiary tabular-nums">
              Allowed range: {formatTime(bounds.minStartS)}–
              {formatTime(bounds.maxEndS)} · min {MIN_TRIM_DURATION_S}s
              {bounds.maxDurationS !== null
                ? ` · max ${bounds.maxDurationS}s`
                : ""}
            </p>
          )}
        </div>
      </div>
      {validationError && (
        <p role="alert" className="text-sm text-status-warning">
          {validationError}
        </p>
      )}
    </section>
  );
}
