"use client";

// Whole-stream timeline view (#67, made scrubbable in #189, restyled in #264). A scrub track spans
// the VOD: the measured chat rate (amber area) and loudness (line) from the result's `activity`
// (#213), and a span per ranked moment with its rank inside. Hovering or dragging shows the time,
// the moment there and a preview frame when preview media exists; clicking a span (or pressing
// Enter on the track) opens that moment's clip pop-up. Under the track, the top moments in stream
// order give one keyboard stop each. An older result without `activity` shows no curve, never an
// invented one (AGENTS.md § 6.3).

import {
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";

import { ScoreValue } from "@/components/results/score-panel";
import { EmptyState } from "@/components/ui/empty-state";
import { InfoTip } from "@/components/ui/info-tip";
import type { Activity, Candidate } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import { titleFor } from "@/lib/reason";

import { activitySummary, drawableActivity } from "./timeline/activity";
import { ActivityCurve } from "./timeline/activity-curve";
import {
  adjacentMomentStart,
  clamp,
  momentAt,
  pctOf,
  popoverAlign,
  rankLabelLanes,
  rulerTicks,
  safeDuration,
  spanGeometry,
  timeAtClientX,
} from "./timeline/geometry";
import { ScrubPreview } from "./timeline/scrub-preview";
import {
  previewSourceFor,
  usePreviewMedia,
} from "./timeline/use-preview-media";

/** Moments drawn as numbered spans; the rest are lighter spans (PRD § 4). */
export const TOP_MOMENTS = 10;

/** Pointer travel (px) after which a press counts as a drag rather than a click. */
const DRAG_THRESHOLD_PX = 5;

type ScrubVia = "pointer" | "keyboard";

/** Whether focus arrived by keyboard (`:focus-visible`), not by a mouse or touch press. */
function isFocusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return false;
  }
}

function spanLabel(candidate: Candidate): string {
  return `${formatTime(candidate.start_s)}–${formatTime(candidate.end_s)}`;
}

/** Where each lane's rank labels sit inside the track. */
const LANE_TOP = ["top-1.5", "bottom-1.5", "top-1/2 -translate-y-1/2"];

export function StreamTimeline({
  jobId,
  durationS,
  candidates,
  scores,
  selectedId,
  onOpen,
  activity,
}: {
  jobId: string;
  durationS: number;
  candidates: readonly Candidate[];
  /** Display scores (0–100) by candidate, for the moment list. */
  scores?: ReadonlyMap<string, number>;
  /** The moment whose pop-up is open, outlined on the track. */
  selectedId: string | null;
  onOpen: (candidate: Candidate) => void;
  /** The result's chat and loudness over the stream; omitted in older results (no curve). */
  activity?: Activity | null;
}) {
  const hintId = useId();
  const pressRef = useRef<{ x: number; dragged: boolean } | null>(null);
  // Set when a press ended a drag, so the click the browser fires after it doesn't open a moment.
  const suppressClickRef = useRef(false);
  // The timeline panel: the scrub label is kept inside it (see ScrubPreview).
  const panelRef = useRef<HTMLElement | null>(null);
  const [cursorS, setCursorS] = useState<number | null>(null);
  const [scrubVia, setScrubVia] = useState<ScrubVia | null>(null);
  // The moment row being hovered or focused: it names the label even where it overlaps a
  // better-ranked one.
  const [rowMomentId, setRowMomentId] = useState<string | null>(null);

  const duration = safeDuration(durationS);
  const ranked = useMemo(
    () => [...candidates].sort((a, b) => a.rank - b.rank),
    [candidates],
  );
  const top = useMemo(() => ranked.slice(0, TOP_MOMENTS), [ranked]);
  const lanes = useMemo(() => rankLabelLanes(top, duration), [top, duration]);
  const ticks = useMemo(() => rulerTicks(duration), [duration]);
  const { sources, ensure, markFailed } = usePreviewMedia(jobId, top, duration);
  const drawable = useMemo(
    () => drawableActivity(activity, duration),
    [activity, duration],
  );
  const summary = useMemo(
    () => activitySummary(activity, duration),
    [activity, duration],
  );

  if (candidates.length === 0) {
    return (
      <EmptyState
        heading="h3"
        title="No moments on this timeline"
        description="This analysis did not find any moments to plot across the stream."
      />
    );
  }

  const topIds = new Set(top.map((c) => c.candidate_id));
  const others = ranked.filter((c) => !topIds.has(c.candidate_id));
  const chronologicalTop = [...top].sort(
    (a, b) => a.start_s - b.start_s || a.rank - b.rank,
  );

  const sliderS =
    cursorS ??
    ranked.find((c) => c.candidate_id === selectedId)?.start_s ??
    ranked[0].start_s;
  const sliderMoment = momentAt(sliderS, ranked, duration);
  const rowMoment =
    rowMomentId !== null
      ? (ranked.find((c) => c.candidate_id === rowMomentId) ?? null)
      : null;
  const scrubMoment = scrubVia ? (rowMoment ?? sliderMoment) : null;
  const previewSource =
    scrubVia !== null
      ? previewSourceFor(sliderS, sources, scrubMoment?.candidate_id ?? null)
      : null;
  const cursorPct = pctOf(sliderS, duration);

  function open(candidate: Candidate | null) {
    if (candidate) onOpen(candidate);
  }

  function showAt(timeS: number, via: ScrubVia, rowId: string | null = null) {
    setCursorS(clamp(timeS, 0, duration));
    setScrubVia(via);
    setRowMomentId(rowId);
  }

  function hide(via: ScrubVia) {
    setScrubVia((current) => (current === via ? null : current));
  }

  // --- Scrub track: pointer -------------------------------------------------------------------

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const press = pressRef.current;
    if (press && Math.abs(event.clientX - press.x) > DRAG_THRESHOLD_PX) {
      press.dragged = true;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    showAt(timeAtClientX(event.clientX, rect, duration), "pointer");
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    pressRef.current = { x: event.clientX, dragged: false };
    suppressClickRef.current = false;
    // Keep receiving moves past the track's edges while dragging.
    const track = event.currentTarget;
    if (typeof track.setPointerCapture === "function") {
      try {
        track.setPointerCapture(event.pointerId);
      } catch {
        // Not every environment can capture this pointer; scrubbing still works inside the track.
      }
    }
  }

  function handlePointerUp() {
    if (pressRef.current?.dragged) suppressClickRef.current = true;
    pressRef.current = null;
  }

  function handleTrackClick(event: MouseEvent<HTMLDivElement>) {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const timeS = timeAtClientX(event.clientX, rect, duration);
    setCursorS(timeS);
    open(momentAt(timeS, ranked, duration));
  }

  // --- Scrub track: keyboard (role="slider") ---------------------------------------------------

  function handleTrackFocus(event: FocusEvent<HTMLDivElement>) {
    void ensure();
    setRowMomentId(null);
    if (isFocusVisible(event.currentTarget)) setScrubVia("keyboard");
  }

  function handleTrackKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const step = Math.max(1, duration / 100) * (event.shiftKey ? 10 : 1);
    let next: number | null = null;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowUp":
        next = sliderS + step;
        break;
      case "ArrowLeft":
      case "ArrowDown":
        next = sliderS - step;
        break;
      case "PageDown":
        next = adjacentMomentStart(sliderS, ranked, 1) ?? sliderS;
        break;
      case "PageUp":
        next = adjacentMomentStart(sliderS, ranked, -1) ?? sliderS;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = duration;
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        setScrubVia("keyboard");
        open(sliderMoment);
        return;
      default:
        return;
    }
    event.preventDefault();
    showAt(next, "keyboard");
  }

  const popoverHint = scrubMoment
    ? scrubVia === "keyboard"
      ? "Press Enter to open"
      : "Click to open"
    : null;
  const sliderValueText = `${formatTime(sliderS)} of ${formatTime(duration)}${
    sliderMoment
      ? `, inside moment #${sliderMoment.rank}: ${titleFor(sliderMoment)}. Press Enter to open it.`
      : ", no ranked moment here."
  }`;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section
        ref={panelRef}
        aria-label="Stream timeline"
        className="flex min-w-0 flex-col gap-3 rounded-card border border-border-subtle bg-surface-panel p-3 sm:p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <ul
            aria-label="Timeline legend"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-secondary"
          >
            <li className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="h-2.5 w-3 rounded-[3px] border border-accent bg-accent/25"
              />
              Top moment
            </li>
            {others.length > 0 && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-3 rounded-[3px] bg-ink-tertiary/30"
                />
                Other moment
              </li>
            )}
            {drawable.chat && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-3 rounded-[3px] border-t-2 border-signal/80 bg-signal/25"
                />
                Chat activity
              </li>
            )}
            {drawable.loudness && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-0.5 w-3 rounded-pill bg-loudness"
                />
                Loudness
              </li>
            )}
          </ul>
          <InfoTip label="About the timeline" side="bottom">
            The whole stream, start to end. Hover or drag along it to preview a
            frame; the numbered spans are the top moments (#1 is the best).
            Click one to open its clip. With the keyboard, arrows move through
            the stream, Page Up and Page Down jump between moments and Enter
            opens the one under the playhead.
          </InfoTip>
        </div>
        {summary && (
          <p className="sr-only" data-testid="activity-summary">
            {summary}
          </p>
        )}

        <div className="flex min-w-0 flex-col gap-1">
          {/* Time ruler on the same percentage scale as every span below. */}
          <div
            aria-hidden="true"
            className="relative h-4 w-full text-2xs text-ink-tertiary tabular-nums"
          >
            {ticks.map((tick, index) => {
              const edge =
                tick.pct === 0
                  ? ""
                  : tick.pct === 100
                    ? "-translate-x-full"
                    : "-translate-x-1/2";
              // Keep the ends and every other interior label on narrow screens.
              const narrowHidden =
                index % 2 === 1 && tick.pct !== 100 ? "hidden sm:inline" : "";
              return (
                <span
                  key={tick.seconds}
                  data-ruler-tick={tick.seconds}
                  style={{ left: `${tick.pct}%` }}
                  className={`absolute top-0 whitespace-nowrap ${edge} ${narrowHidden}`}
                >
                  {formatTime(tick.seconds)}
                </span>
              );
            })}
          </div>

          {/* Scrub track: activity, moment spans with their ranks, and the playhead. */}
          <div className="relative">
            <ScrubPreview
              visible={scrubVia !== null}
              leftPct={cursorPct}
              align={popoverAlign(cursorPct)}
              timeLabel={formatTime(sliderS)}
              momentLabel={
                scrubMoment
                  ? `#${scrubMoment.rank} · ${titleFor(scrubMoment)}`
                  : null
              }
              hint={popoverHint}
              source={previewSource}
              timeS={sliderS}
              onSourceError={markFailed}
              boundsRef={panelRef}
              reserveFrame={sources.length > 0}
            />
            <div
              role="slider"
              tabIndex={0}
              aria-label="Scrub through the stream"
              aria-describedby={hintId}
              aria-valuemin={0}
              aria-valuemax={Math.round(duration)}
              aria-valuenow={Math.round(sliderS)}
              aria-valuetext={sliderValueText}
              data-testid="scrub-track"
              onPointerEnter={() => void ensure()}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={() => {
                pressRef.current = null;
                hide("pointer");
              }}
              onPointerLeave={() => hide("pointer")}
              onClick={handleTrackClick}
              onFocus={handleTrackFocus}
              onBlur={() => hide("keyboard")}
              onKeyDown={handleTrackKeyDown}
              className={`relative h-24 w-full touch-pan-y overflow-hidden rounded-control bg-surface-canvas select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:h-28 ${
                scrubMoment && scrubVia === "pointer"
                  ? "cursor-pointer"
                  : "cursor-crosshair"
              }`}
            >
              {/* Faint gridlines at the ruler's ticks. */}
              {ticks
                .filter((tick) => tick.pct > 0 && tick.pct < 100)
                .map((tick) => (
                  <span
                    key={tick.seconds}
                    aria-hidden="true"
                    style={{ left: `${tick.pct}%` }}
                    className="pointer-events-none absolute inset-y-0 w-px bg-border-subtle"
                  />
                ))}

              {/* Measured chat and loudness, under the moment spans. */}
              <ActivityCurve activity={activity} durationS={duration} />

              {/* Lower-ranked moments first so the top moments paint over them. */}
              {others.map((candidate) => {
                const { leftPct, widthPct } = spanGeometry(candidate, duration);
                const isSelected = candidate.candidate_id === selectedId;
                return (
                  <span
                    key={candidate.candidate_id}
                    aria-hidden="true"
                    data-span-id={candidate.candidate_id}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className={`pointer-events-none absolute inset-y-0 min-w-0.5 ${
                      isSelected
                        ? "border-x-2 border-ink-primary bg-ink-tertiary/35"
                        : "bg-ink-tertiary/20"
                    }`}
                  />
                );
              })}
              {[...top].reverse().map((candidate) => {
                const { leftPct, widthPct } = spanGeometry(candidate, duration);
                const isSelected = candidate.candidate_id === selectedId;
                const isHovered =
                  scrubMoment?.candidate_id === candidate.candidate_id;
                return (
                  <span
                    key={candidate.candidate_id}
                    aria-hidden="true"
                    data-span-id={candidate.candidate_id}
                    data-span-left-pct={leftPct.toFixed(2)}
                    data-span-width-pct={widthPct.toFixed(2)}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className={`pointer-events-none absolute inset-y-0 min-w-0.5 border-x transition-colors duration-150 ${
                      isSelected
                        ? "border-x-2 border-ink-primary bg-accent/40"
                        : isHovered
                          ? "border-accent bg-accent/35"
                          : "border-accent/80 bg-accent/20"
                    }`}
                  />
                );
              })}

              {/* Each top moment's rank, inside its span (lanes keep close ones apart). */}
              {top.map((candidate) => {
                const { leftPct, widthPct } = spanGeometry(candidate, duration);
                const lane = lanes.get(candidate.candidate_id) ?? 0;
                const isSelected = candidate.candidate_id === selectedId;
                return (
                  <span
                    key={candidate.candidate_id}
                    aria-hidden="true"
                    data-rank-label={candidate.candidate_id}
                    data-lane={lane}
                    data-center-pct={(leftPct + widthPct / 2).toFixed(2)}
                    style={{
                      // Centred on the span, but never cut off at the track's ends.
                      left: `clamp(0.75rem, ${leftPct + widthPct / 2}%, calc(100% - 0.75rem))`,
                    }}
                    className={`pointer-events-none absolute z-[1] flex h-5 min-w-5 -translate-x-1/2 items-center justify-center rounded-pill px-1 text-2xs font-bold tabular-nums ${
                      LANE_TOP[lane] ?? LANE_TOP[0]
                    } ${
                      isSelected
                        ? "bg-ink-primary text-surface-canvas"
                        : "bg-accent text-accent-ink"
                    }`}
                  >
                    {candidate.rank}
                  </span>
                );
              })}

              {/* Playhead */}
              {scrubVia !== null && (
                <span
                  aria-hidden="true"
                  data-testid="playhead"
                  style={{ left: `${cursorPct}%` }}
                  className="pointer-events-none absolute inset-y-0 z-10 w-0.5 -translate-x-1/2 bg-ink-primary"
                />
              )}
            </div>
          </div>
          <p id={hintId} className="sr-only">
            Left and Right arrows move through the stream, Page Up and Page Down
            jump between moments, and Enter opens the moment under the playhead.
          </p>
        </div>
      </section>

      {/* Capped, so each row's score stays close to its title on a wide screen. */}
      <section
        aria-labelledby={`${hintId}-moments`}
        className="flex w-full max-w-xl flex-col gap-2"
      >
        <h2
          id={`${hintId}-moments`}
          className="text-xs font-medium text-ink-secondary"
        >
          In stream order
        </h2>
        <ol role="list" className="flex flex-col">
          {chronologicalTop.map((candidate) => (
            <li key={candidate.candidate_id}>
              <button
                type="button"
                aria-label={`Open clip ${candidate.rank}, ${spanLabel(candidate)}: ${titleFor(candidate)}`}
                aria-current={
                  candidate.candidate_id === selectedId ? "true" : undefined
                }
                onClick={() => open(candidate)}
                onFocus={(event) => {
                  void ensure();
                  if (isFocusVisible(event.currentTarget)) {
                    showAt(
                      candidate.start_s,
                      "keyboard",
                      candidate.candidate_id,
                    );
                  }
                }}
                onBlur={() => hide("keyboard")}
                onPointerEnter={() => {
                  void ensure();
                  showAt(candidate.start_s, "pointer", candidate.candidate_id);
                }}
                onPointerLeave={() => hide("pointer")}
                className="grid w-full grid-cols-[2rem_5.5rem_minmax(0,1fr)_auto] items-center gap-3 rounded-control px-2 py-2 text-left text-sm transition-colors hover:bg-surface-control focus-visible:outline-2 focus-visible:outline-focus-ring aria-[current=true]:bg-surface-control"
              >
                <span
                  aria-hidden="true"
                  className="inline-flex h-5 min-w-5 items-center justify-center justify-self-start rounded-pill bg-accent px-1 text-2xs font-bold text-accent-ink tabular-nums"
                >
                  {candidate.rank}
                </span>
                <span className="text-xs text-ink-secondary tabular-nums">
                  {formatTime(candidate.start_s)}
                </span>
                <span className="truncate text-ink-primary">
                  {titleFor(candidate)}
                </span>
                {scores?.has(candidate.candidate_id) ? (
                  <ScoreValue
                    value={scores.get(candidate.candidate_id) ?? 0}
                    className="text-sm!"
                  />
                ) : (
                  <span />
                )}
              </button>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
