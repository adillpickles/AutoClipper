"use client";

// Visual charts for Steps 1–4 of `/how-it-works` (#354):
// 1. Zoomed 10-second window strip (`ZoomedWindowStrip`)
// 2. Real stream activity curve with viewer-clipped moments (`SignalsCurveChart`)
// 3. Combined z-score & 3-window smoothed curve with peak picking (`ScoreCurveChart`)
// 4. Top 10 candidates highlighted on the activity curve, each linking to Results (`TopTenCurveChart`)
//
// Every chart pairs color with shape, stroke style, or direct text labels so nothing depends on
// color alone, and includes a screen-reader summary.

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import {
  VIEW_H,
  VIEW_W,
  activitySummary,
} from "@/components/timeline/activity";
import { ChatGapSwatch } from "@/components/timeline/activity-curve";
import {
  RANK_LABEL_SLOT_PX,
  clamp,
  isInWindow,
  pctOf,
  rankLabelLanes,
  rulerTicks,
  spanGeometry,
  type TimeWindow,
} from "@/components/timeline/geometry";
import { Badge } from "@/components/ui/badge";
import { FOCUS_RING } from "@/components/ui/button";
import type { Activity, AnalysisResult, Candidate } from "@/lib/api/types";
import { formatTime } from "@/lib/format";
import {
  candidateResultsHref,
  windowedActivityPaths,
  type ActivityScoreCurve,
  type SignalStats,
  type WindowStrip,
} from "@/lib/how-it-works";
import { titleFor } from "@/lib/reason";

const NO_CHAT_HATCH =
  "bg-[repeating-linear-gradient(135deg,var(--color-signal)_0_1px,transparent_1px_6px)]";

/** Shared time ruler aligned to `span`. */
function TimeRuler({ span }: { span: TimeWindow }) {
  const ticks = useMemo(() => rulerTicks(span, 5), [span]);
  return (
    <div
      aria-hidden="true"
      className="relative mt-1.5 h-4 text-2xs text-ink-tertiary tabular-nums select-none"
    >
      {ticks.map((tick, i) => {
        const align =
          i === 0
            ? "translate-x-0"
            : i === ticks.length - 1
              ? "-translate-x-full"
              : "-translate-x-1/2";
        return (
          <span
            key={tick.seconds}
            style={{ left: `${tick.pct}%` }}
            className={`absolute top-0 whitespace-nowrap ${align}`}
          >
            {formatTime(tick.seconds)}
          </span>
        );
      })}
    </div>
  );
}

/** Dimmed overlay bands when viewing the whole VOD of a ranged analysis. */
function RangeOverlayBands({
  rangeWindow,
  span,
}: {
  rangeWindow: TimeWindow | null;
  span: TimeWindow;
}) {
  if (!rangeWindow) return null;
  const startPct = pctOf(rangeWindow.startS, span);
  const endPct = pctOf(rangeWindow.endS, span);
  if (startPct <= 0.5 && endPct >= 99.5) return null;
  return (
    <>
      {startPct > 0.5 && (
        <span
          aria-hidden="true"
          style={{ width: `${startPct}%` }}
          className="pointer-events-none absolute inset-y-0 left-0 border-r border-dashed border-ink-tertiary/60 bg-surface-canvas/65"
        />
      )}
      {endPct < 99.5 && (
        <span
          aria-hidden="true"
          style={{ width: `${100 - endPct}%` }}
          className="pointer-events-none absolute inset-y-0 right-0 border-l border-dashed border-ink-tertiary/60 bg-surface-canvas/65"
        />
      )}
    </>
  );
}

/** Base SVG rendering the windowed chat area, dashed loudness line, and missing-chat hatch. */
function WindowedActivityLayer({
  activity,
  durationS,
  span,
}: {
  activity: Activity | null | undefined;
  durationS: number;
  span: TimeWindow;
}) {
  const paths = useMemo(
    () => windowedActivityPaths(activity, durationS, span),
    [activity, durationS, span],
  );
  if (!paths) return null;

  return (
    <>
      {paths.chatGaps.map((gap) => (
        <span
          key={gap.startS}
          aria-hidden="true"
          data-testid="hiw-chat-gap"
          style={{ left: `${gap.leftPct}%`, width: `${gap.widthPct}%` }}
          className={`pointer-events-none absolute inset-y-0 border-b border-dashed border-signal/70 opacity-35 ${NO_CHAT_HATCH}`}
        />
      ))}
      <svg
        aria-hidden="true"
        focusable="false"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        preserveAspectRatio="none"
        className="pointer-events-none absolute inset-0 h-full w-full"
      >
        {paths.chat.map((d, i) => (
          <path
            key={`chat-${i}`}
            d={d}
            className="fill-signal/25 stroke-signal/85"
            strokeWidth={1.5}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {paths.loudness.map((d, i) => (
          <path
            key={`loudness-${i}`}
            d={d}
            className="fill-none stroke-loudness"
            strokeWidth={1.4}
            strokeDasharray="5 3"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
    </>
  );
}

// --- Step 1: Zoomed 10-second window strip ------------------------------------------------------

export function ZoomedWindowStrip({
  strip,
  top10,
  focusCandidate,
  onSelectCandidate,
}: {
  strip: WindowStrip;
  top10: readonly Candidate[];
  focusCandidate: Candidate | null;
  onSelectCandidate: (candidateId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
        <span className="tabular-nums">
          Zoomed 2-minute strip:{" "}
          <strong className="font-medium text-ink-primary">
            {formatTime(strip.stripStartS)}–{formatTime(strip.stripEndS)}
          </strong>{" "}
          ({strip.windows.length} × 10 s windows out of{" "}
          {strip.totalWindows.toLocaleString("en-US")})
        </span>
        {top10.length > 0 && (
          <div
            role="group"
            aria-label="Center window strip on a top moment"
            className="flex flex-wrap items-center gap-1"
          >
            <span className="mr-1 text-2xs text-ink-tertiary">Focus clip:</span>
            {top10.map((candidate) => {
              const active =
                focusCandidate?.candidate_id === candidate.candidate_id;
              return (
                <button
                  key={candidate.candidate_id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectCandidate(candidate.candidate_id)}
                  className={`inline-flex h-6 min-w-7 items-center justify-center rounded-pill px-2 text-2xs font-medium tabular-nums transition-colors ${
                    active
                      ? "bg-accent font-semibold text-accent-ink"
                      : "bg-surface-control text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary"
                  } ${FOCUS_RING}`}
                >
                  #{candidate.rank}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 12 ten-second windows: 3x4 on 375px phone, 6x2 on sm, 12x1 on lg */}
      <ol
        aria-label={`Ten-second windows from ${formatTime(strip.stripStartS)} to ${formatTime(strip.stripEndS)}`}
        className="grid grid-cols-3 gap-1.5 sm:grid-cols-6 lg:grid-cols-12"
      >
        {strip.windows.map((cell) => {
          const chatH =
            cell.chatNorm !== null
              ? Math.max(8, Math.round(cell.chatNorm * 100))
              : 0;
          const loudH =
            cell.loudnessNorm !== null
              ? Math.max(8, Math.round(cell.loudnessNorm * 100))
              : 0;
          return (
            <li
              key={cell.windowNumber}
              data-testid="window-cell"
              data-in-focus={cell.inFocusCandidate ? "true" : "false"}
              className={`flex flex-col justify-between rounded-control border p-2 transition-colors ${
                cell.inFocusCandidate
                  ? "border-accent-border bg-accent-soft/70"
                  : "border-border-subtle bg-surface-canvas"
              }`}
            >
              <div className="flex items-center justify-between gap-1 text-2xs tabular-nums">
                <span className="font-medium text-ink-primary">
                  {formatTime(cell.startS)}
                </span>
                {cell.topRank !== null && (
                  <span
                    className={`rounded-pill px-1.5 text-[10px] leading-4 font-semibold ${
                      cell.inFocusCandidate
                        ? "bg-accent text-accent-ink"
                        : "bg-surface-elevated text-ink-secondary"
                    }`}
                  >
                    #{cell.topRank}
                  </span>
                )}
              </div>

              {/* Dual signal bars inside the 10 s window */}
              <div
                aria-hidden="true"
                className="relative my-2 flex h-12 items-end justify-center gap-1.5 rounded-[4px] bg-surface-panel px-1.5 pt-1.5 pb-1"
              >
                {cell.chatMissing ? (
                  <span
                    className={`h-full w-3 rounded-[2px] border border-dashed border-signal/70 opacity-60 ${NO_CHAT_HATCH}`}
                    title="Chat data missing"
                  />
                ) : (
                  <span
                    style={{ height: `${chatH}%` }}
                    className={`w-3 rounded-t-[2px] ${
                      cell.chatNorm !== null
                        ? "bg-signal/85"
                        : "bg-surface-control"
                    }`}
                  />
                )}
                <span
                  style={{ height: `${loudH}%` }}
                  className={`w-3 rounded-t-[2px] ${
                    cell.loudnessNorm !== null
                      ? "bg-loudness"
                      : "bg-surface-control"
                  }`}
                />
              </div>

              <div className="flex min-h-[2.75rem] flex-col gap-0.5 text-[10px] leading-tight text-ink-tertiary tabular-nums">
                <span className="whitespace-nowrap">
                  {cell.chatMissing
                    ? "No chat"
                    : cell.chatRate !== null
                      ? `${cell.chatRate.toFixed(1)}/s`
                      : "Chat —"}
                </span>
                <span className="whitespace-nowrap">
                  {cell.loudnessDbfs !== null
                    ? `${Math.round(cell.loudnessDbfs)} dB`
                    : "Audio —"}
                </span>
                {cell.hasViewerClips && (
                  <span className="font-medium whitespace-nowrap text-accent-soft-ink">
                    ◆ Clipped
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-tertiary">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-[2px] bg-signal/85"
            />
            Chat bar (msg/s)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-[2px] bg-loudness"
            />
            Loudness bar (dBFS)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-[2px] border border-accent-border bg-accent-soft"
            />
            Overlaps clip #{focusCandidate?.rank ?? 1}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="text-accent-soft-ink">
              ◆
            </span>
            Viewer-clipped window
          </span>
        </div>
        {strip.activityStepS !== null && strip.activityStepS > 10 && (
          <span>
            Timeline activity averages {strip.activityStepS} s (
            {strip.windowsPerActivityBin} windows) per point; scoring runs on 10
            s windows.
          </span>
        )}
      </div>
    </div>
  );
}

// --- Step 2: Real signals curve + viewer clips --------------------------------------------------

export function SignalsCurveChart({
  result,
  span,
  rangeWindow,
  stats,
}: {
  result: AnalysisResult;
  span: TimeWindow;
  rangeWindow: TimeWindow | null;
  stats: SignalStats;
}) {
  const durationS = result.vod.duration_s;
  const srText = useMemo(() => {
    const base =
      activitySummary(result.activity, durationS) ??
      "No activity curve was saved with this analysis.";
    const clipsNote =
      stats.viewerClipMarkers.length > 0
        ? ` ${stats.viewerClipMarkers.length} viewer-clipped moments are marked along the stream.`
        : " No viewer-clipped moments appear in this span.";
    return `${base}${clipsNote}`;
  }, [result.activity, durationS, stats.viewerClipMarkers.length]);

  return (
    <figure className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-secondary">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {stats.hasChat && (
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block h-2.5 w-3 rounded-[2px] border border-signal bg-signal/30"
              />
              Chat speed (amber area)
            </span>
          )}
          {stats.hasLoudness && (
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block w-4 border-t-2 border-dashed border-loudness"
              />
              Audio loudness (dashed blue line)
            </span>
          )}
          {stats.chatMissingStretches.length > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <ChatGapSwatch />
              No chat data
            </span>
          )}
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="text-accent">
              ◆
            </span>
            Viewer-clipped moments ({stats.viewerClipMarkers.length} in view)
          </span>
        </div>
      </div>

      <div
        role="img"
        aria-label={srText}
        data-testid="signals-curve-chart"
        className="relative h-40 w-full overflow-hidden rounded-card border border-border-subtle bg-surface-canvas sm:h-44"
      >
        <RangeOverlayBands rangeWindow={rangeWindow} span={span} />
        <WindowedActivityLayer
          activity={result.activity}
          durationS={durationS}
          span={span}
        />

        {/* Viewer-clipped moment markers (diamond + vertical stem) */}
        {stats.viewerClipMarkers.map((marker) => {
          const leftPct = pctOf(marker.midS, span);
          return (
            <span
              key={marker.candidateId}
              data-testid="viewer-clip-marker"
              style={{ left: `${leftPct}%` }}
              title={`${formatTime(marker.startS)}–${formatTime(marker.endS)} · ${marker.nViewerClips} viewer clip${marker.nViewerClips === 1 ? "" : "s"}`}
              className="pointer-events-none absolute inset-y-0 -translate-x-1/2"
            >
              <span className="absolute top-3 bottom-0 left-1/2 w-px -translate-x-1/2 bg-accent/45" />
              <span className="absolute top-1 left-1/2 -translate-x-1/2 text-[11px] leading-none text-accent">
                ◆
              </span>
            </span>
          );
        })}

        {!stats.hasChat && !stats.hasLoudness && (
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-ink-tertiary">
            This analysis did not save timeline activity data. Re-analyze the
            VOD to plot its chat and loudness curves.
          </div>
        )}
      </div>
      <TimeRuler span={span} />

      {/* Measured summary stats */}
      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="rounded-control bg-surface-canvas px-3 py-2">
          <dt className="text-2xs text-ink-tertiary">Peak chat rate</dt>
          <dd className="mt-0.5 text-sm font-medium text-ink-primary tabular-nums">
            {stats.chatPeak
              ? `${stats.chatPeak.value.toFixed(1)} msg/s at ${formatTime(stats.chatPeak.timeS)}`
              : "Not available"}
          </dd>
          {stats.chatMean !== null && (
            <p className="text-2xs text-ink-tertiary tabular-nums">
              Stream mean: {stats.chatMean.toFixed(1)} msg/s
            </p>
          )}
        </div>
        <div className="rounded-control bg-surface-canvas px-3 py-2">
          <dt className="text-2xs text-ink-tertiary">Peak audio loudness</dt>
          <dd className="mt-0.5 text-sm font-medium text-ink-primary tabular-nums">
            {stats.loudnessPeak
              ? `${stats.loudnessPeak.value.toFixed(1)} dBFS at ${formatTime(stats.loudnessPeak.timeS)}`
              : "Not available"}
          </dd>
          {stats.loudnessMean !== null && (
            <p className="text-2xs text-ink-tertiary tabular-nums">
              Audible mean: {stats.loudnessMean.toFixed(1)} dBFS
            </p>
          )}
        </div>
        <div className="rounded-control bg-surface-canvas px-3 py-2">
          <dt className="text-2xs text-ink-tertiary">Viewer clips on VOD</dt>
          <dd className="mt-0.5 text-sm font-medium text-ink-primary tabular-nums">
            {stats.nViewerClipsTotal === null
              ? "Unavailable"
              : stats.nViewerClipsTotal === 0
                ? "None yet"
                : `${stats.nViewerClipsTotal.toLocaleString("en-US")} clips`}
          </dd>
          <p className="text-2xs text-ink-tertiary tabular-nums">
            {stats.viewerClipMarkers.length} clipped moment
            {stats.viewerClipMarkers.length === 1 ? "" : "s"} in shown span
          </p>
        </div>
      </dl>
      <figcaption className="sr-only">{srText}</figcaption>
    </figure>
  );
}

// --- Step 3: Combined z-score & smoothed peak curve ---------------------------------------------

export function ScoreCurveChart({
  curve,
  span,
  focusCandidate,
}: {
  curve: ActivityScoreCurve | null;
  span: TimeWindow;
  focusCandidate: Candidate | null;
}) {
  if (!curve) {
    return (
      <div className="rounded-card border border-border-subtle bg-surface-canvas px-4 py-8 text-center text-sm text-ink-tertiary">
        No activity curve is saved on this analysis to reconstruct its window
        scores.
      </div>
    );
  }

  const spanLen = Math.max(1, span.endS - span.startS);
  const padTop = 16;
  const padBottom = 14;
  const height = 140;
  const scoreRange = Math.max(0.5, curve.maxScore - curve.minScore);
  const toX = (s: number) =>
    clamp(((s - span.startS) / spanLen) * VIEW_W, 0, VIEW_W);
  const toY = (score: number) =>
    height -
    padBottom -
    ((score - curve.minScore) / scoreRange) * (height - padTop - padBottom);

  const zeroY = toY(0);

  const buildPath = (
    pick: (p: ActivityScoreCurve["points"][number]) => number | null,
  ) => {
    const segs: string[] = [];
    let active: string[] = [];
    for (const p of curve.points) {
      const val = pick(p);
      if (val === null) {
        if (active.length > 0) {
          segs.push(active.join(" "));
          active = [];
        }
        continue;
      }
      active.push(
        `${active.length === 0 ? "M" : "L"}${toX(p.midS).toFixed(1)} ${toY(val).toFixed(1)}`,
      );
    }
    if (active.length > 0) segs.push(active.join(" "));
    return segs;
  };

  const rawPaths = buildPath((p) => p.rawScore);
  const smoothedPaths = buildPath((p) => p.smoothedScore);
  const focusGeom =
    focusCandidate && isInWindow(focusCandidate, span)
      ? spanGeometry(focusCandidate, span)
      : null;

  const summary = `Combined z-score curve over ${formatTime(span.startS)} to ${formatTime(span.endS)}: ${curve.keptPeakCount} peaks kept at least 60 seconds apart, ${curve.suppressedPeakCount} nearby peaks suppressed.`;

  return (
    <figure className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-secondary">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block w-4 border-t border-ink-tertiary/70"
            />
            Raw combined z
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block w-4 border-t-2 border-accent"
            />
            3-window smoothed
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-full bg-accent"
            />
            Kept peaks ({curve.keptPeakCount})
          </span>
          {curve.suppressedPeakCount > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block size-2.5 rounded-full border-2 border-ink-secondary bg-surface-canvas"
              />
              Suppressed within 60 s ({curve.suppressedPeakCount})
            </span>
          )}
        </div>
      </div>

      <div
        role="img"
        aria-label={summary}
        data-testid="score-curve-chart"
        className="relative h-36 w-full overflow-hidden rounded-card border border-border-subtle bg-surface-canvas sm:h-40"
      >
        {focusGeom && (
          <span
            aria-hidden="true"
            style={{
              left: `${focusGeom.leftPct}%`,
              width: `${Math.max(focusGeom.widthPct, 0.8)}%`,
            }}
            className="pointer-events-none absolute inset-y-0 border-x border-accent-border bg-accent-soft/50"
          />
        )}

        <svg
          aria-hidden="true"
          focusable="false"
          viewBox={`0 0 ${VIEW_W} ${height}`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full"
        >
          {/* z = 0 stream baseline */}
          <line
            x1={0}
            x2={VIEW_W}
            y1={zeroY}
            y2={zeroY}
            className="stroke-border-strong"
            strokeDasharray="4 4"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          {rawPaths.map((d, i) => (
            <path
              key={`raw-${i}`}
              d={d}
              className="fill-none stroke-ink-tertiary/50"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {smoothedPaths.map((d, i) => (
            <path
              key={`smooth-${i}`}
              d={d}
              className="fill-none stroke-accent"
              strokeWidth={2}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>

        {/* Peak dots positioned in HTML so circles stay circular regardless of aspect ratio */}
        {curve.peaks.map((peak) => {
          const leftPct = pctOf(peak.timeS, span);
          const topPct = (toY(peak.smoothedScore) / height) * 100;
          return (
            <span
              key={peak.index}
              data-testid={peak.kept ? "kept-peak" : "suppressed-peak"}
              title={`${peak.kept ? "Kept peak" : "Suppressed (<60 s from taller peak)"} at ${formatTime(peak.timeS)} · smoothed z=${peak.smoothedScore.toFixed(2)}`}
              style={{ left: `${leftPct}%`, top: `${topPct}%` }}
              className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full ${
                peak.kept
                  ? "size-2.5 bg-accent ring-2 ring-surface-canvas"
                  : "size-2 border-2 border-ink-secondary bg-surface-canvas"
              }`}
            />
          );
        })}

        <span
          aria-hidden="true"
          style={{ top: `${clamp((zeroY / height) * 100, 10, 88)}%` }}
          className="pointer-events-none absolute left-2 -translate-y-full text-[10px] text-ink-tertiary"
        >
          Stream average (z = 0)
        </span>
      </div>
      <TimeRuler span={span} />
      <figcaption className="text-2xs text-ink-tertiary">
        {curve.stepS > 10
          ? `Score curve shown from this result's downsampled ${curve.stepS} s activity series (${curve.hasChat && curve.hasLoudness ? "chat z + loudness z" : curve.hasChat ? "chat z only" : "loudness z only"}); each clip below shows its exact 10 s pipeline score.`
          : `Combined z-score curve computed directly on this analysis's 10 s windows.`}
      </figcaption>
    </figure>
  );
}

// --- Step 4: Top 10 highlighted on the activity curve -------------------------------------------

const LANE_TOP = ["top-2", "top-10", "top-[4.5rem]"];

function useElementWidth(): [(node: HTMLDivElement | null) => void, number] {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!node) return;
    const measure = () => setWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, width];
}

export function TopTenCurveChart({
  jobId,
  result,
  span,
  rangeWindow,
  top10,
  otherCandidates,
  focusCandidateId,
  onFocusCandidate,
}: {
  jobId: string;
  result: AnalysisResult;
  span: TimeWindow;
  rangeWindow: TimeWindow | null;
  top10: readonly Candidate[];
  otherCandidates: readonly Candidate[];
  focusCandidateId: string | null;
  onFocusCandidate: (candidateId: string) => void;
}) {
  const [trackRef, trackPx] = useElementWidth();
  const shownTop = useMemo(
    () => top10.filter((c) => isInWindow(c, span)),
    [top10, span],
  );
  const shownOthers = useMemo(
    () => otherCandidates.filter((c) => isInWindow(c, span)),
    [otherCandidates, span],
  );
  const lanes = useMemo(() => {
    const gapPct =
      trackPx > 0 ? ((RANK_LABEL_SLOT_PX + 4) / trackPx) * 100 : 4.5;
    const edgePct = trackPx > 0 ? (16 / trackPx) * 100 : 3;
    return rankLabelLanes(shownTop, span, { gapPct, edgePct });
  }, [shownTop, span, trackPx]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-secondary">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-full bg-accent"
            />
            Top 10 ranked clips (click any rank to open in Results)
          </span>
          {shownOthers.length > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block h-2.5 w-3 rounded-[2px] bg-surface-elevated"
              />
              Other candidates ({shownOthers.length})
            </span>
          )}
        </div>
      </div>

      <div
        ref={trackRef}
        data-testid="top10-curve-chart"
        className="relative h-40 w-full overflow-hidden rounded-card border border-border-subtle bg-surface-canvas sm:h-44"
      >
        <RangeOverlayBands rangeWindow={rangeWindow} span={span} />
        <WindowedActivityLayer
          activity={result.activity}
          durationS={result.vod.duration_s}
          span={span}
        />

        {/* Non-top-10 shortlist / viewer-clip candidates subtly behind top 10 */}
        {shownOthers.map((candidate) => {
          const { leftPct, widthPct } = spanGeometry(candidate, span);
          return (
            <span
              key={candidate.candidate_id}
              aria-hidden="true"
              style={{
                left: `${leftPct}%`,
                width: `${Math.max(widthPct, 0.4)}%`,
              }}
              className="pointer-events-none absolute inset-y-0 bg-ink-secondary/12"
            />
          );
        })}

        {/* Top 10 candidate spans & clickable rank pills */}
        {shownTop.map((candidate) => {
          const { leftPct, widthPct } = spanGeometry(candidate, span);
          const centerPct = clamp(leftPct + widthPct / 2, 3, 97);
          const lane =
            lanes.get(candidate.candidate_id) ?? (candidate.rank - 1) % 3;
          const isFocus = candidate.candidate_id === focusCandidateId;
          const title = titleFor(candidate);
          return (
            <div key={candidate.candidate_id}>
              <span
                aria-hidden="true"
                style={{
                  left: `${leftPct}%`,
                  width: `${Math.max(widthPct, 0.8)}%`,
                }}
                className={`pointer-events-none absolute inset-y-0 border-x transition-colors ${
                  isFocus
                    ? "border-accent bg-accent/25"
                    : "border-accent/50 bg-accent/14"
                }`}
              />
              <Link
                href={candidateResultsHref(jobId, candidate.candidate_id)}
                onMouseEnter={() => onFocusCandidate(candidate.candidate_id)}
                onFocus={() => onFocusCandidate(candidate.candidate_id)}
                style={{ left: `${centerPct}%` }}
                aria-label={`Open clip #${candidate.rank}: ${title} (${formatTime(candidate.start_s)}–${formatTime(candidate.end_s)})`}
                data-testid={`top10-marker-${candidate.rank}`}
                className={`absolute ${LANE_TOP[lane]} z-10 inline-flex h-6 min-w-6 -translate-x-1/2 items-center justify-center rounded-pill px-1.5 text-2xs font-bold tabular-nums transition-transform hover:scale-110 ${
                  isFocus
                    ? "bg-primary text-primary-ink ring-2 ring-accent"
                    : "bg-accent text-accent-ink hover:bg-accent-hover"
                } ${FOCUS_RING}`}
              >
                {candidate.rank}
              </Link>
            </div>
          );
        })}
      </div>
      <TimeRuler span={span} />

      {/* Accessible hint for small screens / keyboard users */}
      {shownTop.length === 0 && (
        <p className="text-sm text-ink-tertiary">
          No top-10 moments fall inside this view.
        </p>
      )}
    </div>
  );
}

/** Source chip helper shared with the Top 10 list. */
export function CandidateSourceBadge({
  source,
}: {
  source: Candidate["source"];
}) {
  if (source === "both") {
    return <Badge tone="success">Signal + viewer clip</Badge>;
  }
  if (source === "viewer_clips") {
    return <Badge tone="accent">Viewer clip</Badge>;
  }
  return <Badge tone="neutral">Signal discovery</Badge>;
}
