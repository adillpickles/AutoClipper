"use client";

// "See it on a real stream" (#354): one finished analysis in three stages on one chart. Cut: the
// stream as 10-second pieces. Score: each piece's saved rank score. Pick: the app's clips (the
// saved score peaks spaced apart, and any moments viewers clipped). Zoomed to one stretch by default; "Whole stream"
// shows all of it. Pointing (or the arrow keys, in score order) explains a piece or a clip.

import Link from "next/link";
import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { formatTime } from "@/lib/format";
import {
  byScore,
  clipHref,
  defaultStretch,
  hitMarker,
  pickWhy,
  pieceGrid,
  piecesIn,
  markerRows,
  scoreWords,
  shareScore,
  seriesPath,
  shareHeight,
  xOf,
  type ClipPick,
  type DrawnMarker,
  type Explanation,
  type Span,
  scoresAddUpSignals,
} from "@/lib/how-it-works";
import {
  fixed,
  hasSignals,
  pieceMath,
  ruleWords,
  skippedPeaks,
} from "@/lib/how-it-works-math";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import { ModelScore } from "./model-score";
import { PointsBars } from "./points-bars";
import { markerTone } from "./marker-tone";
import { useElementWidth } from "./use-element-width";

export type Stage = "cut" | "score" | "pick";
type Scope = "stretch" | "whole";

const STAGES = [
  { value: "cut", label: "1 Cut" },
  { value: "score", label: "2 Score" },
  { value: "pick", label: "3 Pick" },
] as const;

const STREAM_SCOPES = [
  { value: "stretch", label: "Close up" },
  { value: "whole", label: "Whole stream" },
] as const;

const VIDEO_SCOPES = [
  { value: "stretch", label: "Close up" },
  { value: "whole", label: "Whole video" },
] as const;

/** Above this many visible pieces, piece borders would merge into a solid block. */
const MAX_DRAWN_BORDERS = 160;
/** Chart area below the marker strip, as a fraction of the SVG's height (viewBox units). */
const TOP = 6;
const MARKER_ROW_PX = 24;
const MARKER_TOP_PX = 4;
/** The plot keeps at least this height however many rows the markers stack into. */
export const PLOT_MIN_PX = 96;
/** Where zero sits when some scores are negative: below-normal pieces get the bottom quarter. */
const ZERO_AT = 0.75;

type Active =
  | {
      kind: "piece";
      startS: number;
      endS: number;
      index: number;
      score: number | null;
    }
  | { kind: "pick"; rank: number }
  | null;

function gapWords(seconds: number): string {
  if (seconds === 60) return "a minute";
  return seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} s`;
}

function stageLine(stage: Stage, e: Explanation): string {
  if (stage === "cut") {
    return `Cut into ${e.pieceCount.toLocaleString("en-US")} ten-second pieces.`;
  }
  if (stage === "score") {
    const line = scoreLine(e);
    return e.trace?.clip_points
      ? `${line} Moments viewers clipped score higher.`
      : line;
  }
  if (e.picks.length === 0) return "Nothing stood out enough to make a clip.";
  const clipped = e.picks.filter((p) => p.fromViewers).length;
  const others = e.picks.length - clipped;
  // The spacing is only promised for score peaks the result saved; older results only kept
  // their clips, whose middles can sit closer together.
  const allSpaced = e.picks.every((p) => p.fromViewers || p.spaced);
  const top = allSpaced
    ? others === 1
      ? "The highest peak"
      : `The ${others} highest peaks, at least ${gapWords(e.minGapS)} apart,`
    : others === 1
      ? "The best moment"
      : `The ${others} best moments`;
  if (clipped === 0) {
    return others === 1 ? `${top} becomes a clip.` : `${top} become clips.`;
  }
  const moments = `${clipped} ${clipped === 1 ? "moment" : "moments"} viewers clipped`;
  if (others === 0) return `The clips are ${moments}.`;
  return `${top} and ${moments}.`;
}

/** The Score stage's sentence: only the signals that went into this result's scores. */
function scoreLine(e: Explanation): string {
  if (e.scoredFrom === "random") return "Each piece gets a random score.";
  if (e.scoredFrom === "most_replayed")
    return "Each piece is scored by how often YouTube viewers replayed it (its Most replayed data).";
  if (e.scoredFrom === "no_signals")
    return "No chat or audio was available, so pieces weren’t scored.";
  const what = {
    chat_and_voice: [
      "chat and voice",
      "chat and voice jump above",
      "chat speed and voice loudness",
    ],
    chat: ["chat", "chat jumps above", "chat speed"],
    voice: ["voice", "the voice gets louder than", "voice loudness"],
  }[e.scoredFrom];
  if (e.model) {
    return e.scoredFrom === "chat_and_voice"
      ? `A trained model scores each piece from ${e.model.signals} chat and voice signals.`
      : `A trained model scores each piece from its ${what[0]}.`;
  }
  return e.pieces
    ? `Higher when ${what[1]} usual.`
    : `Each piece is scored from ${what[2]}.`;
}

export function StreamExample({
  jobId,
  explanation: e,
}: {
  jobId: string;
  explanation: Explanation;
}) {
  const reduced = usePrefersReducedMotion();
  const [stage, setStage] = useState<Stage>("cut");
  const [scope, setScope] = useState<Scope>("stretch");
  const [active, setActive] = useState<Active>(null);
  const [shownView, setShownView] = useState<string | null>(null);
  const { ref: chartRef, width } = useElementWidth<HTMLDivElement>();

  const stretch = useMemo(
    () => defaultStretch(e.picks, e.analyzed),
    [e.picks, e.analyzed],
  );
  const canZoom = stretch.endS - stretch.startS < e.durationS;
  const span: Span =
    scope === "stretch" && canZoom ? stretch : { startS: 0, endS: e.durationS };
  const spanWidth = span.endS - span.startS;

  // Grow the bars in each time the stage or the view changes.
  const view = `${stage}:${scope}`;
  const shown = shownView === view;
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShownView(view));
    return () => cancelAnimationFrame(frame);
  }, [view]);

  const visiblePieces = useMemo(
    () => (e.pieces ? piecesIn(e.pieces, span) : null),
    [e.pieces, span.startS, span.endS], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const grid = useMemo(
    () => pieceGrid(span, e.analyzed, e.durationS),
    [span.startS, span.endS, e.analyzed, e.durationS], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const visiblePicks = e.picks.filter(
    (p) => p.peakS >= span.startS && p.peakS <= span.endS,
  );

  // The score axis: zero sits where the visible scores put it.
  const scoreIsShare = e.model?.scoreIsShare ?? false;
  const scale = useMemo(() => {
    const scores = visiblePieces?.map((p) => p.score) ?? [];
    if (scoreIsShare) {
      const top = Math.max(1, ...scores);
      const y = (s: number) => 100 - shareHeight(s, top) * (100 - TOP);
      return { zeroY: 100, y };
    }
    const max = Math.max(1, ...scores);
    const min = Math.min(0, ...scores);
    const zeroY = min < 0 ? TOP + (100 - TOP) * ZERO_AT : 100;
    const y = (s: number) =>
      s >= 0
        ? zeroY - (s / max) * (zeroY - TOP)
        : zeroY + (s / min) * (100 - zeroY);
    return { zeroY, y };
  }, [visiblePieces, scoreIsShare]);

  // Number markers that would overlap stack into rows.
  const clampX = (raw: number) =>
    width > MARKER_ROW_PX
      ? Math.min(Math.max(raw, MARKER_ROW_PX / 2), width - MARKER_ROW_PX / 2)
      : raw;
  const rows = markerRows(
    visiblePicks.map((p) => clampX((xOf(p.peakS, span) / 1000) * width)),
    MARKER_ROW_PX + 2,
  );
  const rowCount = rows.length > 0 ? Math.max(...rows) + 1 : 1;
  const drawnMarkers: DrawnMarker[] = visiblePicks.map((p, i) => ({
    rank: p.rank,
    xPx: clampX((xOf(p.peakS, span) / 1000) * width),
    yPx: MARKER_TOP_PX + rows[i] * MARKER_ROW_PX + MARKER_ROW_PX / 2,
  }));
  const markerStrip = stage === "pick" ? rowCount * MARKER_ROW_PX + 6 : 12;

  // Keyboard order: pieces in time order (cut), by score (score), clips by rank (pick).
  const keyItems: NonNullable<Active>[] = useMemo(() => {
    if (stage === "pick") {
      return visiblePicks.map((p) => ({ kind: "pick" as const, rank: p.rank }));
    }
    if (stage === "score" && visiblePieces) {
      return byScore(visiblePieces).map((p) => ({
        kind: "piece" as const,
        startS: p.startS,
        endS: p.endS,
        index: p.index,
        score: p.score,
      }));
    }
    if (visiblePieces) {
      return visiblePieces.map((p) => ({
        kind: "piece" as const,
        startS: p.startS,
        endS: p.endS,
        index: p.index,
        score: p.score,
      }));
    }
    return grid.map((g) => ({
      kind: "piece" as const,
      startS: g.startS,
      endS: g.endS,
      index: g.index,
      score: null,
    }));
  }, [stage, visiblePicks, visiblePieces, grid]);

  function pieceAt(t: number): Active {
    if (visiblePieces) {
      const p = visiblePieces.find((q) => t >= q.startS && t < q.endS);
      return p
        ? {
            kind: "piece",
            startS: p.startS,
            endS: p.endS,
            index: p.index,
            score: p.score,
          }
        : null;
    }
    const g = grid.find((q) => t >= q.startS && t < q.endS);
    return g
      ? {
          kind: "piece",
          startS: g.startS,
          endS: g.endS,
          index: g.index,
          score: null,
        }
      : null;
  }

  function onPointer(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const f = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    const t = span.startS + f * spanWidth;
    if (stage === "pick") {
      // The marker drawn under the pointer wins (stacked markers share x), then the nearest
      // peak in time for the chart body.
      const hit = hitMarker(
        drawnMarkers,
        event.clientX - box.left,
        event.clientY - box.top,
      );
      if (hit !== null) {
        setActive({ kind: "pick", rank: hit });
        return;
      }
      let best: ClipPick | null = null;
      for (const p of visiblePicks) {
        const d = Math.abs(p.peakS - t) / spanWidth;
        if (
          d <= 0.04 &&
          (best === null || d < Math.abs(best.peakS - t) / spanWidth)
        ) {
          best = p;
        }
      }
      if (best) {
        setActive({ kind: "pick", rank: best.rank });
        return;
      }
    }
    setActive(pieceAt(t));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (keyItems.length === 0) return;
    const at = keyItems.findIndex((item) =>
      item.kind === "pick"
        ? active?.kind === "pick" && active.rank === item.rank
        : active?.kind === "piece" && active.startS === item.startS,
    );
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = at === -1 ? 0 : Math.min(keyItems.length - 1, at + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = at === -1 ? 0 : Math.max(0, at - 1);
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = keyItems.length - 1;
    }
    if (next !== null) {
      event.preventDefault();
      setActive(keyItems[next]);
    }
  }

  const activePick =
    active?.kind === "pick"
      ? (e.picks.find((p) => p.rank === active.rank) ?? null)
      : null;

  let readout = "Tap the chart for details.";
  if (active?.kind === "piece") {
    const time = `${formatTime(active.startS)}–${formatTime(active.endS)}`;
    if (stage === "cut") {
      readout = `Piece ${(active.index + 1).toLocaleString("en-US")} of ${e.pieceCount.toLocaleString("en-US")} · ${time}`;
    } else if (active.score !== null) {
      if (scoresAddUpSignals(e)) {
        const shown = fixed(active.score, 1);
        readout = `${time} · score ${shown}, ${scoreWords(Number(shown), e.scoredFrom)}`;
      } else if (e.scoredFrom === "most_replayed") {
        readout = `${time} · score ${fixed(active.score, 2)} of 1`;
      } else if (scoreIsShare) {
        const math = pieceMath(e.trace, active.index, e.durationS);
        readout = `${time} · score ${math ? shareScore(math).total : fixed(active.score, 3)}`;
      } else {
        readout = `${time} · score ${fixed(active.score, 2)}`;
      }
    } else {
      readout = time;
    }
    const pick = e.picks.find(
      (p) => p.peakS >= active.startS && p.peakS < active.endS,
    );
    if (pick && stage !== "cut") readout += ` · clip ${pick.rank}`;
  } else if (activePick) {
    readout = `Clip ${activePick.rank} · ${formatTime(activePick.startS)} · ${pickWhy(activePick, e.scoredFrom)}`;
  }

  // Score: how one piece got its number, the pointed one or else the top one in view.
  const formulaPiece =
    stage === "score" && e.trace && visiblePieces && visiblePieces.length > 0
      ? active?.kind === "piece"
        ? active.index
        : byScore(visiblePieces)[0].index
      : null;
  const formula =
    formulaPiece !== null
      ? pieceMath(e.trace, formulaPiece, e.durationS)
      : null;

  // Pick: high peaks that didn't become clips, and why.
  const skipped = stage === "pick" ? skippedPeaks(e) : [];

  const motion = reduced ? "none" : "transform 450ms var(--ease-out)";
  const barStyle = {
    transformBox: "view-box" as const,
    transformOrigin: `0 ${scale.zeroY}px`,
    transform: shown || reduced ? "scaleY(1)" : "scaleY(0)",
    transition: motion,
  };
  const activeStart = active?.kind === "piece" ? active.startS : null;
  const drawBorders =
    (visiblePieces?.length ?? grid.length) <= MAX_DRAWN_BORDERS;
  const pieceW = (10 / spanWidth) * 1000;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedToggle
          label="Stage"
          options={STAGES}
          value={stage}
          onChange={(v) => {
            setStage(v);
            setActive(null);
          }}
        />
        {canZoom && (
          <SegmentedToggle
            label="View"
            options={
              e.scoredFrom === "most_replayed" ? VIDEO_SCOPES : STREAM_SCOPES
            }
            value={scope}
            onChange={(v) => {
              setScope(v);
              setActive(null);
            }}
          />
        )}
      </div>

      <p
        className="text-label font-medium text-ink-primary"
        data-testid="stage-line"
      >
        {stageLine(stage, e)}
      </p>

      <div
        role="group"
        aria-label="Stream chart. Arrow keys step through it."
        tabIndex={0}
        onKeyDown={onKeyDown}
        className={`rounded-card ${FOCUS_RING}`}
        data-testid="example-chart"
        data-stage={stage}
      >
        <div
          ref={chartRef}
          className="relative flex min-h-48 touch-none flex-col overflow-hidden rounded-card bg-surface-canvas sm:min-h-64"
          onPointerMove={onPointer}
          onPointerDown={onPointer}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") setActive(null);
          }}
        >
          {/* The marker rows get their own height, so stacked markers never squeeze the plot. */}
          <div
            aria-hidden="true"
            className="shrink-0"
            style={{ height: markerStrip }}
            data-testid="example-marker-strip"
          />
          <div
            aria-hidden="true"
            className="relative flex-1"
            style={{ minHeight: PLOT_MIN_PX }}
            data-testid="example-plot"
          >
            <svg
              viewBox="0 0 1000 100"
              preserveAspectRatio="none"
              className="absolute inset-0 h-full w-full"
            >
              {/* Chat and voice behind everything. */}
              {e.chat && (
                <path
                  d={seriesPath(e.chat, e.stepS, span, { area: true, top: 30 })}
                  fill="var(--signal)"
                  fillOpacity={stage === "cut" || !e.pieces ? 0.18 : 0.04}
                  stroke="var(--signal)"
                  strokeOpacity={stage === "cut" || !e.pieces ? 0.9 : 0.2}
                  strokeWidth={1.25}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {e.loudness && (
                <path
                  d={seriesPath(e.loudness, e.stepS, span, { top: 55 })}
                  fill="none"
                  stroke="var(--loudness)"
                  strokeOpacity={stage === "cut" || !e.pieces ? 1 : 0.2}
                  strokeWidth={1.25}
                  vectorEffect="non-scaling-stroke"
                />
              )}

              {/* Cut: the pieces. */}
              {stage === "cut" &&
                drawBorders &&
                (visiblePieces ?? grid).map((p, i) => (
                  <rect
                    key={p.startS}
                    x={xOf(p.startS, span)}
                    y={0}
                    width={Math.max(0, xOf(p.endS, span) - xOf(p.startS, span))}
                    height={100}
                    fill={i % 2 === 0 ? "white" : "transparent"}
                    fillOpacity={0.035}
                    stroke="var(--border-strong)"
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}

              {/* Score and pick: one bar per piece. */}
              {stage !== "cut" && visiblePieces && (
                <g style={barStyle}>
                  <line
                    x1={0}
                    x2={1000}
                    y1={scale.zeroY}
                    y2={scale.zeroY}
                    stroke="var(--border-strong)"
                    vectorEffect="non-scaling-stroke"
                  />
                  {visiblePieces.map((p) => {
                    const y = scale.y(p.score);
                    const isPeak =
                      stage === "pick" &&
                      e.picks.some(
                        (k) => k.peakS >= p.startS && k.peakS < p.endS,
                      );
                    return (
                      <rect
                        key={p.index}
                        x={
                          xOf(p.startS, span) +
                          (drawBorders ? pieceW * 0.12 : 0)
                        }
                        width={Math.max(0.6, pieceW * (drawBorders ? 0.76 : 1))}
                        y={Math.min(y, scale.zeroY)}
                        height={Math.max(0.4, Math.abs(scale.zeroY - y))}
                        fill={
                          p.score >= 0 ? "var(--accent)" : "var(--ink-tertiary)"
                        }
                        fillOpacity={
                          isPeak
                            ? 1
                            : stage === "pick"
                              ? 0.22
                              : p.score >= 0
                                ? 0.85
                                : 0.25
                        }
                      />
                    );
                  })}
                </g>
              )}

              {/* Pick: each clip's stretch, and the spacing kept around a score peak. */}
              {stage === "pick" &&
                visiblePicks.map((p) => (
                  <g key={p.rank}>
                    {scope === "stretch" && p.spaced && (
                      <rect
                        data-testid="spacing-band"
                        x={xOf(p.peakS - e.minGapS, span)}
                        width={
                          xOf(p.peakS + e.minGapS, span) -
                          xOf(p.peakS - e.minGapS, span)
                        }
                        y={0}
                        height={100}
                        fill="white"
                        fillOpacity={0.03}
                      />
                    )}
                    <rect
                      x={xOf(p.startS, span)}
                      width={Math.max(
                        1.5,
                        xOf(p.endS, span) - xOf(p.startS, span),
                      )}
                      y={0}
                      height={100}
                      fill="var(--accent)"
                      fillOpacity={activePick?.rank === p.rank ? 0.3 : 0.14}
                    />
                  </g>
                ))}

              {/* Pick: high peaks that were skipped, dashed. */}
              {stage === "pick" &&
                skipped
                  .filter(
                    (k) => k.startS >= span.startS && k.startS <= span.endS,
                  )
                  .map((k) => (
                    <line
                      key={k.index}
                      data-testid="skipped-peak"
                      x1={xOf(k.startS + 5, span)}
                      x2={xOf(k.startS + 5, span)}
                      y1={0}
                      y2={100}
                      stroke="var(--ink-tertiary)"
                      strokeDasharray="3 3"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}

              {/* The piece being explained. */}
              {activeStart !== null && (
                <rect
                  x={xOf(activeStart, span)}
                  width={Math.max(2, pieceW)}
                  y={0}
                  height={100}
                  fill="white"
                  fillOpacity={0.14}
                />
              )}
            </svg>
          </div>

          {stage === "pick" &&
            visiblePicks.map((p, i) => {
              const on = activePick?.rank === p.rank;
              return (
                <span
                  key={p.rank}
                  aria-hidden="true"
                  className={`pointer-events-none absolute flex size-6 -translate-x-1/2 items-center justify-center rounded-full text-2xs font-semibold ${markerTone(
                    p,
                    on,
                  )}`}
                  style={{
                    left: `clamp(${MARKER_ROW_PX / 2}px, ${xOf(p.peakS, span) / 10}%, calc(100% - ${MARKER_ROW_PX / 2}px))`,
                    top: MARKER_TOP_PX + rows[i] * MARKER_ROW_PX,
                    opacity: shown || reduced ? 1 : 0,
                    transition: reduced
                      ? "none"
                      : `opacity 250ms ${120 + i * 60}ms`,
                  }}
                >
                  {p.rank}
                </span>
              );
            })}
        </div>

        <div className="mt-1.5 flex justify-between text-2xs text-ink-tertiary tabular-nums">
          <span>{formatTime(span.startS)}</span>
          <span>{formatTime(span.endS)}</span>
        </div>
      </div>

      <p
        aria-live="polite"
        className="min-h-5 text-sm text-ink-secondary"
        data-testid="example-readout"
      >
        {readout}
      </p>

      {formula && hasSignals(formula) && scoresAddUpSignals(e) && (
        <div
          className="flex flex-col gap-2 rounded-card bg-surface-panel p-3"
          data-testid="piece-formula"
        >
          <p className="text-2xs text-ink-tertiary tabular-nums">
            {formatTime(formula.startS)}–{formatTime(formula.endS)}
          </p>
          <PointsBars e={e} math={formula} />
          {formula.rule && (
            <p className="text-sm text-ink-secondary">
              Lowered to {fixed(formula.ruled)}: {ruleWords(formula.rule.flags)}
              .
            </p>
          )}
          {formula.clips > 0 && (
            <p className="text-sm text-ink-secondary">
              Raised to {fixed(formula.final)}: viewers clipped it.
            </p>
          )}
        </div>
      )}

      {formula && scoreIsShare && (
        <div className="flex flex-col gap-2 rounded-card bg-surface-panel p-3">
          <p className="text-2xs text-ink-tertiary tabular-nums">
            {formatTime(formula.startS)}–{formatTime(formula.endS)}
          </p>
          <ModelScore e={e} math={formula} />
        </div>
      )}

      {stage === "pick" && e.picks.length > 0 && (
        <div
          className="flex flex-col gap-1.5 rounded-card bg-surface-panel p-3"
          data-testid="pick-why"
        >
          <p className="text-sm text-ink-primary">
            {e.scoredFrom === "no_signals"
              ? "Listed in stream order (no chat or audio to score)."
              : "Ranked by score, not time."}
          </p>
          {skipped.map((k) => (
            <p key={k.index} className="text-sm text-ink-secondary">
              Skipped{" "}
              <span className="tabular-nums">{formatTime(k.startS)}</span>
              {k.reason.kind === "spacing"
                ? ` (${fixed(k.score)}): too close to ${
                    k.reason.byRank !== null
                      ? `clip ${k.reason.byRank}`
                      : `a higher peak at ${formatTime(k.reason.byStartS)}`
                  }.`
                : `: ${ruleWords(k.reason.flags)}, ${fixed(k.base)} → ${fixed(k.score)}.`}
            </p>
          ))}
        </div>
      )}

      {stage === "pick" && e.picks.length > 0 && (
        <ol
          className="grid gap-2 sm:grid-cols-2"
          aria-label="Clips, best first"
        >
          {e.picks.map((p) => {
            const on = activePick?.rank === p.rank;
            return (
              <li key={p.rank}>
                <Link
                  href={clipHref(jobId, p.candidateId)}
                  onPointerEnter={() =>
                    setActive({ kind: "pick", rank: p.rank })
                  }
                  onFocus={() => setActive({ kind: "pick", rank: p.rank })}
                  className={`flex min-h-12 items-center gap-3 rounded-card px-3 py-2 transition-colors ${
                    on
                      ? "bg-surface-elevated"
                      : "bg-surface-control hover:bg-surface-elevated"
                  } ${FOCUS_RING}`}
                >
                  <span
                    aria-hidden="true"
                    className={`flex size-7 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${markerTone(p, false)}`}
                  >
                    {p.rank}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-medium text-ink-primary">
                      <span className="sr-only">Clip {p.rank}: </span>
                      {p.title}
                    </span>
                    <span className="text-2xs text-ink-secondary">
                      {formatTime(p.startS)} · {pickWhy(p, e.scoredFrom)}
                    </span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
