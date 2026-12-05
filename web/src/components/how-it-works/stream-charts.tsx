"use client";

// Visual charts for Steps 1–4 of `/how-it-works` (#354):
// 1. Zoomed 10-second windows + separate true-resolution saved activity bins (`ZoomedWindowStrip`)
// 2. Real stream activity curve with focusable clip-backed candidate markers (`SignalsCurveChart`)
// 3. Exact saved per-window rank score curve (`ScoreCurveChart`), or a clearly labelled
//    conceptual illustration (`ConceptScoreIllustration`) for older results without `window_scores`
// 4. Top 10 candidates highlighted on the activity curve (`TopTenCurveChart`)
//
// Every chart pairs color with shape, stroke pattern, or text labels, includes numeric scales,
// supports keyboard/touch inspection of markers, and stays overflow-free at 375 px.

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import { VIEW_H, VIEW_W } from "@/components/timeline/activity";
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
  type SavedScoreCurve,
  type SignalStats,
  type WindowStrip,
} from "@/lib/how-it-works";
import { CONCEPT_ILLUSTRATION } from "@/lib/how-it-works-data";
import { titleFor } from "@/lib/reason";

const NO_CHAT_HATCH =
  "bg-[repeating-linear-gradient(135deg,var(--color-signal)_0_1px,transparent_1px_6px)]";

function fmtSigned(value: number, decimals = 1): string {
  const fixed = Math.abs(value).toFixed(decimals);
  if (Math.abs(value) < 0.05 && decimals === 1) return "0";
  return value < 0 ? `−${fixed}` : `+${fixed}`;
}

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

// --- Step 1: 10-second windows + aligned true-resolution saved activity bins --------------------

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
  const isCoarseActivity =
    strip.activityStepS !== null && strip.activityStepS > 10;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
        <span className="tabular-nums">
          Zoomed strip:{" "}
          <strong className="font-medium text-ink-primary">
            {formatTime(strip.stripStartS)}–{formatTime(strip.stripEndS)}
          </strong>{" "}
          ({strip.windows.length} × 10 s windows
          {strip.totalWindows !== null
            ? ` out of ${strip.totalWindows.toLocaleString("en-US")} ranked`
            : ""}
          )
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

      {/* Track A: Exact VOD-aligned 10 s window boundaries (plus saved 10 s rank scores when present) */}
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-tertiary">
          <span className="font-medium text-ink-secondary">
            10-second window grid
            {strip.hasWindowScores
              ? " · saved per-window rank scores"
              : " · VOD-aligned boundaries"}
          </span>
          {!strip.hasWindowScores && (
            <span>
              Per-window rank scores were not saved on this older result
            </span>
          )}
        </div>

        <ol
          aria-label={`Ten-second windows from ${formatTime(strip.stripStartS)} to ${formatTime(strip.stripEndS)}`}
          className="grid grid-cols-3 gap-1.5 sm:grid-cols-6 lg:grid-cols-12"
        >
          {strip.windows.map((cell) => {
            const barH =
              cell.rankScoreNorm !== null
                ? Math.max(10, Math.round(cell.rankScoreNorm * 100))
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

                {strip.hasWindowScores ? (
                  <div
                    aria-hidden="true"
                    className="relative my-2 flex h-11 items-end justify-center rounded-[4px] bg-surface-panel px-1.5 pt-1.5 pb-1"
                  >
                    <span
                      style={{ height: `${barH}%` }}
                      className={`w-4 rounded-t-[2px] ${
                        cell.isKeptPeak
                          ? "bg-accent"
                          : cell.isPeak
                            ? "bg-ink-secondary"
                            : "bg-accent/45"
                      }`}
                    />
                  </div>
                ) : (
                  <div className="my-1.5 flex items-center text-[10px] text-ink-tertiary tabular-nums">
                    <span>
                      W{cell.windowNumber} ·{" "}
                      {Math.round(cell.endS - cell.startS)} s
                    </span>
                  </div>
                )}

                <div className="flex min-h-[2rem] flex-col justify-end gap-0.5 text-[10px] leading-tight text-ink-tertiary tabular-nums">
                  {cell.rankScore !== null ? (
                    <span className="font-medium whitespace-nowrap text-ink-secondary">
                      {cell.rankScore.toFixed(2)}
                      {cell.isKeptPeak ? " ●" : cell.isPeak ? " ○" : ""}
                    </span>
                  ) : (
                    <span className="whitespace-nowrap">
                      {formatTime(cell.startS)}–{formatTime(cell.endS)}
                    </span>
                  )}
                  {cell.overlapsClipBackedCandidate && (
                    <span className="whitespace-nowrap text-accent-soft-ink">
                      Clip-backed
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>

      {/* Track B: Saved activity bins at their true step_s resolution — never duplicated */}
      {strip.activityBins.length > 0 && strip.activityStepS !== null && (
        <div
          data-testid="activity-bins-track"
          className="flex flex-col gap-2 rounded-card border border-border-subtle bg-surface-canvas p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
            <span className="font-medium text-ink-primary">
              Saved timeline activity bins ({strip.activityStepS} s per bin
              {isCoarseActivity
                ? ` ≈ ${strip.windowsPerActivityBin} windows averaged per bin`
                : " · matches 10 s windows"}
              )
            </span>
            <span className="text-ink-tertiary">
              {strip.activityBins.length} saved bin
              {strip.activityBins.length === 1 ? "" : "s"} covering this strip
            </span>
          </div>

          <ol
            aria-label={`Saved ${strip.activityStepS}-second activity bins overlapping ${formatTime(strip.stripStartS)} to ${formatTime(strip.stripEndS)}`}
            className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
          >
            {strip.activityBins.map((bin) => {
              const chatH =
                bin.chatNorm !== null
                  ? Math.max(10, Math.round(bin.chatNorm * 100))
                  : 0;
              const loudH =
                bin.loudnessNorm !== null
                  ? Math.max(10, Math.round(bin.loudnessNorm * 100))
                  : 0;
              return (
                <li
                  key={bin.binIndex}
                  data-testid="activity-bin-cell"
                  className="flex items-center gap-3 rounded-control border border-border-subtle bg-surface-panel px-2.5 py-2"
                >
                  <div
                    aria-hidden="true"
                    className="flex h-10 w-9 shrink-0 items-end justify-center gap-1 rounded-[4px] bg-surface-canvas px-1 pt-1 pb-0.5"
                  >
                    {bin.chatMissing ? (
                      <span
                        className={`h-full w-3 rounded-[2px] border border-dashed border-signal/70 opacity-60 ${NO_CHAT_HATCH}`}
                        title="No chat data in this bin"
                      />
                    ) : (
                      <span
                        style={{ height: `${chatH}%` }}
                        className={`w-3 rounded-t-[2px] ${
                          bin.chatNorm !== null
                            ? "bg-signal/85"
                            : "bg-surface-control"
                        }`}
                      />
                    )}
                    <span
                      style={{ height: `${loudH}%` }}
                      className={`w-3 rounded-t-[2px] ${
                        bin.loudnessNorm !== null
                          ? "bg-loudness"
                          : "bg-surface-control"
                      }`}
                    />
                  </div>
                  <div className="min-w-0 flex-1 text-2xs tabular-nums">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-ink-primary">
                        {formatTime(bin.binStartS)}–{formatTime(bin.binEndS)}
                      </span>
                      {bin.clippedAtEdge && (
                        <span className="text-[10px] text-ink-tertiary">
                          (partial in strip)
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-ink-secondary">
                      {bin.chatMissing
                        ? "Chat: missing"
                        : bin.chatRate !== null
                          ? `Chat: ${bin.chatRate.toFixed(1)} msg/s`
                          : "Chat: —"}
                    </p>
                    <p className="text-ink-tertiary">
                      {bin.loudnessMissing
                        ? "Loudness: unmeasured"
                        : bin.loudnessDbfs !== null
                          ? `Mean RMS: ${bin.loudnessDbfs.toFixed(1)} dBFS`
                          : "Loudness: —"}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>

          {isCoarseActivity && (
            <p className="text-2xs text-ink-tertiary">
              Each {strip.activityStepS} s bin averages the measured 10 s
              windows starting inside it (it is only marked missing when none of
              its windows were measured, so a bin spanning a gap can still show
              an average from its measured windows).
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-ink-tertiary">
        {strip.hasWindowScores && (
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-[2px] bg-accent"
            />
            Per-window rank score (● kept peak, ○ suppressed)
          </span>
        )}
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-[2px] bg-signal/85"
          />
          Binned chat rate (msg/s)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-[2px] bg-loudness"
          />
          Binned mean RMS loudness (dBFS)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-[2px] border border-accent-border bg-accent-soft"
          />
          Overlaps clip #{focusCandidate?.rank ?? 1}
        </span>
      </div>
    </div>
  );
}

// --- Step 2: Real signals curve + focusable clip-backed candidate markers -----------------------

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
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null);

  const selectedMarker = useMemo(
    () =>
      stats.clipBackedCandidates.find(
        (m) => m.candidateId === selectedMarkerId,
      ) ?? null,
    [stats.clipBackedCandidates, selectedMarkerId],
  );
  const selectedCandidate = useMemo(
    () =>
      selectedMarker
        ? (result.candidates.find(
            (c) => c.candidate_id === selectedMarker.candidateId,
          ) ?? null)
        : null,
    [result.candidates, selectedMarker],
  );

  const stepLabel =
    stats.activityStepS !== null ? `${stats.activityStepS} s` : "saved";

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
              Chat speed ({stepLabel} bins, amber area)
            </span>
          )}
          {stats.hasLoudness && (
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block w-4 border-t-2 border-dashed border-loudness"
              />
              Binned mean-RMS loudness (dashed blue line)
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
            Clip-backed candidates ({stats.clipBackedCandidates.length} in view,
            candidate spans)
          </span>
        </div>
      </div>

      <div
        role="img"
        aria-label={stats.spanSummary}
        data-testid="signals-curve-chart"
        className="relative h-40 w-full overflow-hidden rounded-card border border-border-subtle bg-surface-canvas sm:h-44"
      >
        <RangeOverlayBands rangeWindow={rangeWindow} span={span} />
        <WindowedActivityLayer
          activity={result.activity}
          durationS={durationS}
          span={span}
        />

        {/* Focusable button markers for clip-backed candidates (keyboard + touch friendly) */}
        {stats.clipBackedCandidates.map((marker) => {
          const leftPct = clamp(pctOf(marker.midS, span), 2, 98);
          const active = selectedMarker?.candidateId === marker.candidateId;
          return (
            <button
              key={marker.candidateId}
              type="button"
              data-testid="clip-backed-marker"
              aria-pressed={active}
              aria-label={`Clip-backed candidate #${marker.rank}, candidate span ${formatTime(marker.startS)} to ${formatTime(marker.endS)}, ${marker.nViewerClips} overlapping viewer clip${marker.nViewerClips === 1 ? "" : "s"}`}
              onClick={() =>
                setSelectedMarkerId((curr) =>
                  curr === marker.candidateId ? null : marker.candidateId,
                )
              }
              onFocus={() => setSelectedMarkerId(marker.candidateId)}
              style={{ left: `${leftPct}%` }}
              className={`absolute top-0 bottom-0 w-5 -translate-x-1/2 cursor-pointer focus-visible:z-20 ${FOCUS_RING}`}
            >
              <span
                aria-hidden="true"
                className={`absolute top-4 bottom-0 left-1/2 w-px -translate-x-1/2 ${
                  active ? "bg-accent" : "bg-accent/45"
                }`}
              />
              <span
                aria-hidden="true"
                className={`absolute top-1 left-1/2 -translate-x-1/2 text-[11px] leading-none transition-transform ${
                  active ? "scale-125 text-ink-primary" : "text-accent"
                }`}
              >
                ◆
              </span>
            </button>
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

      {/* Interactive keyboard/touch readout for the selected clip-backed candidate marker */}
      <div
        aria-live="polite"
        className="rounded-control border border-border-subtle bg-surface-canvas px-3 py-2 text-2xs text-ink-secondary"
      >
        {selectedMarker ? (
          <span className="tabular-nums">
            <strong className="font-medium text-ink-primary">
              Clip-backed candidate #{selectedMarker.rank}
              {selectedCandidate ? ` · ${titleFor(selectedCandidate)}` : ""}
            </strong>{" "}
            — candidate span {formatTime(selectedMarker.startS)}–
            {formatTime(selectedMarker.endS)} ({selectedMarker.nViewerClips}{" "}
            overlapping viewer clip
            {selectedMarker.nViewerClips === 1 ? "" : "s"}; source:{" "}
            {selectedMarker.source}). Original Twitch clip offsets may sit
            anywhere within or partly outside the candidate interval.
          </span>
        ) : stats.clipBackedCandidates.length > 0 ? (
          <span>
            Tap or focus any <span className="text-accent">◆</span> marker above
            to inspect that clip-backed candidate&apos;s span and viewer-clip
            count. Markers show candidate timing, not raw Twitch clip offsets.
          </span>
        ) : (
          <span>No clip-backed candidates fall inside this span.</span>
        )}
      </div>

      {/* Measured span-scoped bin statistics */}
      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="rounded-control bg-surface-canvas px-3 py-2">
          <dt className="text-2xs text-ink-tertiary">
            Busiest {stepLabel} chat bin (shown span)
          </dt>
          <dd className="mt-0.5 text-sm font-medium text-ink-primary tabular-nums">
            {stats.chatPeakBin
              ? `${stats.chatPeakBin.value.toFixed(1)} msg/s (${formatTime(stats.chatPeakBin.binStartS)}–${formatTime(stats.chatPeakBin.binEndS)})`
              : "Not available"}
          </dd>
          {stats.chatSpanMean !== null && (
            <p className="text-2xs text-ink-tertiary tabular-nums">
              Shown-span bin average: {stats.chatSpanMean.toFixed(1)} msg/s
            </p>
          )}
        </div>
        <div className="rounded-control bg-surface-canvas px-3 py-2">
          <dt className="text-2xs text-ink-tertiary">
            Binned mean-RMS loudness (shown span)
          </dt>
          <dd className="mt-0.5 text-sm font-medium text-ink-primary tabular-nums">
            {stats.loudnessPeakBin
              ? `${stats.loudnessPeakBin.value.toFixed(1)} dBFS (${formatTime(stats.loudnessPeakBin.binStartS)}–${formatTime(stats.loudnessPeakBin.binEndS)})`
              : "Not available"}
          </dd>
          <p className="text-2xs text-ink-tertiary tabular-nums">
            {stats.loudnessMinBin
              ? `Lowest measured bin: ${stats.loudnessMinBin.value.toFixed(1)} dBFS · scorer uses 10 s peak linear RMS`
              : "Drawn from binned mean frame RMS (dBFS)"}
          </p>
        </div>
        <div className="rounded-control bg-surface-canvas px-3 py-2">
          <dt className="text-2xs text-ink-tertiary">
            Clip-backed candidates &amp; VOD clips
          </dt>
          <dd className="mt-0.5 text-sm font-medium text-ink-primary tabular-nums">
            {stats.clipBackedCandidates.length} clip-backed candidate
            {stats.clipBackedCandidates.length === 1 ? "" : "s"} in span
          </dd>
          <p className="text-2xs text-ink-tertiary tabular-nums">
            VOD total:{" "}
            {stats.nViewerClipsTotal === null
              ? "Unavailable"
              : stats.nViewerClipsTotal === 0
                ? "None yet"
                : `${stats.nViewerClipsTotal.toLocaleString("en-US")} viewer clips`}
          </p>
        </div>
      </dl>
      <figcaption className="sr-only">{stats.spanSummary}</figcaption>
    </figure>
  );
}

// --- Step 3: Exact saved score curve OR clearly labelled conceptual illustration ----------------

export function ScoreCurveChart({
  curve,
  span,
  rangeWindow,
  focusCandidate,
}: {
  curve: SavedScoreCurve;
  span: TimeWindow;
  rangeWindow: TimeWindow | null;
  focusCandidate: Candidate | null;
}) {
  const [selectedPeakIdx, setSelectedPeakIdx] = useState<number | null>(null);
  const spanLen = Math.max(1, span.endS - span.startS);
  const padTop = 16;
  const padBottom = 14;
  const height = 148;
  const scoreRange = Math.max(0.5, curve.maxScore - curve.minScore);
  const toX = (s: number) =>
    clamp(((s - span.startS) / spanLen) * VIEW_W, 0, VIEW_W);
  const toY = (score: number) =>
    height -
    padBottom -
    ((score - curve.minScore) / scoreRange) * (height - padTop - padBottom);

  const zeroY = toY(0);

  const visiblePoints = useMemo(
    () =>
      curve.points.filter((p) => p.endS > span.startS && p.startS < span.endS),
    [curve.points, span.startS, span.endS],
  );
  const visiblePeaks = useMemo(
    () =>
      curve.peaks.filter((p) => p.midS >= span.startS && p.midS <= span.endS),
    [curve.peaks, span.startS, span.endS],
  );

  const selectedPeak = useMemo(
    () => visiblePeaks.find((p) => p.windowIndex === selectedPeakIdx) ?? null,
    [visiblePeaks, selectedPeakIdx],
  );

  const rawPath = visiblePoints
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${toX(p.midS).toFixed(1)} ${toY(p.score).toFixed(1)}`,
    )
    .join(" ");
  const smoothedPath = visiblePoints
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${toX(p.midS).toFixed(1)} ${toY(p.smoothed).toFixed(1)}`,
    )
    .join(" ");

  const focusGeom =
    focusCandidate && isInWindow(focusCandidate, span)
      ? spanGeometry(focusCandidate, span)
      : null;

  const summary = `Saved 10-second pipeline rank scores over ${formatTime(curve.rankedStartS)} to ${formatTime(curve.rankedEndS)} (${curve.points.length} windows, range ${curve.minScore.toFixed(1)} to ${curve.maxScore.toFixed(1)}): ${curve.rawPeakCount} local peaks found, ${curve.keptPeakCount} kept at least ${curve.minGapS} seconds apart, ${curve.suppressedPeakCount} suppressed.`;

  return (
    <figure className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-secondary">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block w-4 border-t border-dashed border-ink-secondary"
            />
            10 s rank score{curve.rulesApplied ? " (after #192 rules)" : ""}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block w-4 border-t-2 border-accent"
            />
            {curve.smoothWindows}-window smoothed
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
              Suppressed within {curve.minGapS} s ({curve.suppressedPeakCount})
            </span>
          )}
        </div>
      </div>

      <div
        role="img"
        aria-label={summary}
        data-testid="score-curve-chart"
        className="relative h-40 w-full overflow-hidden rounded-card border border-border-subtle bg-surface-canvas"
      >
        <RangeOverlayBands rangeWindow={rangeWindow} span={span} />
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
          {/* y = 0 reference line */}
          <line
            x1={0}
            x2={VIEW_W}
            y1={zeroY}
            y2={zeroY}
            className="stroke-border-strong"
            strokeDasharray="3 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          {rawPath && (
            <path
              d={rawPath}
              className="fill-none stroke-ink-secondary/75"
              strokeWidth={1.15}
              strokeDasharray="4 3"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {smoothedPath && (
            <path
              d={smoothedPath}
              className="fill-none stroke-accent"
              strokeWidth={2}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>

        {/* Numeric y-axis scale labels */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-1.5 left-1.5 flex flex-col justify-between text-[10px] leading-none text-ink-tertiary tabular-nums"
        >
          <span className="rounded bg-surface-canvas/85 px-1">
            {fmtSigned(curve.maxScore)}
          </span>
          <span className="rounded bg-surface-canvas/85 px-1">
            {fmtSigned(curve.minScore)}
          </span>
        </div>
        <span
          aria-hidden="true"
          style={{ top: `${clamp((zeroY / height) * 100, 14, 84)}%` }}
          className="pointer-events-none absolute right-2 -translate-y-full rounded bg-surface-canvas/80 px-1 text-[10px] text-ink-tertiary tabular-nums"
        >
          0.0
        </span>

        {/* Keyboard & touch focusable peak buttons */}
        {visiblePeaks.map((peak) => {
          const leftPct = clamp(pctOf(peak.midS, span), 2, 98);
          const topPct = clamp((toY(peak.smoothed) / height) * 100, 8, 92);
          const active = selectedPeak?.windowIndex === peak.windowIndex;
          return (
            <button
              key={peak.windowIndex}
              type="button"
              data-testid={peak.kept ? "kept-peak" : "suppressed-peak"}
              aria-pressed={active}
              aria-label={`${peak.kept ? "Kept peak" : `Suppressed peak within ${curve.minGapS} s`} at window ${formatTime(peak.startS)} to ${formatTime(peak.endS)}, rank score ${peak.score.toFixed(2)}, smoothed ${peak.smoothed.toFixed(2)}`}
              onClick={() =>
                setSelectedPeakIdx((curr) =>
                  curr === peak.windowIndex ? null : peak.windowIndex,
                )
              }
              onFocus={() => setSelectedPeakIdx(peak.windowIndex)}
              style={{ left: `${leftPct}%`, top: `${topPct}%` }}
              className={`absolute inline-flex size-5 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full focus-visible:z-20 ${FOCUS_RING}`}
            >
              <span
                aria-hidden="true"
                className={`rounded-full transition-transform ${
                  active ? "scale-125" : ""
                } ${
                  peak.kept
                    ? "size-2.5 bg-accent ring-2 ring-surface-canvas"
                    : "size-2.5 border-2 border-ink-secondary bg-surface-canvas"
                }`}
              />
            </button>
          );
        })}
      </div>
      <TimeRuler span={span} />

      <div
        aria-live="polite"
        className="rounded-control border border-border-subtle bg-surface-canvas px-3 py-2 text-2xs text-ink-secondary tabular-nums"
      >
        {selectedPeak ? (
          <span>
            <strong className="font-medium text-ink-primary">
              {selectedPeak.kept
                ? "Kept peak"
                : `Suppressed peak (< ${curve.minGapS} s from higher-scoring peak)`}
            </strong>{" "}
            · window {formatTime(selectedPeak.startS)}–
            {formatTime(selectedPeak.endS)} · rank score{" "}
            <strong className="text-ink-primary">
              {selectedPeak.score.toFixed(2)}
            </strong>{" "}
            · smoothed {selectedPeak.smoothed.toFixed(2)}
            {selectedPeak.candidateIds.length > 0
              ? ` · candidate ${selectedPeak.candidateIds.join(", ")}`
              : ""}
          </span>
        ) : (
          <span>
            Exact saved 10 s rank scores from this run (
            {curve.points.length.toLocaleString("en-US")} windows,{" "}
            {curve.rawPeakCount} raw peaks → {curve.keptPeakCount} kept). Tap or
            focus any peak dot to inspect its window score.
          </span>
        )}
      </div>
      <figcaption className="sr-only">{summary}</figcaption>
    </figure>
  );
}

/**
 * Clearly labelled conceptual illustration used ONLY when an older saved result lacks
 * `window_scores`. Never reports counts as this run's pipeline counts.
 */
export function ConceptScoreIllustration() {
  const { raw, smoothed, keptIndices, suppressedIndices, windowS } =
    CONCEPT_ILLUSTRATION;
  const n = raw.length;
  const padTop = 18;
  const padBottom = 16;
  const height = 140;
  const minVal = -0.5;
  const maxVal = 3.4;
  const spanVal = maxVal - minVal;
  const toX = (i: number) => ((i + 0.5) / n) * VIEW_W;
  const toY = (v: number) =>
    height -
    padBottom -
    ((v - minVal) / spanVal) * (height - padTop - padBottom);
  const zeroY = toY(0);

  const rawPath = raw
    .map(
      (v, i) =>
        `${i === 0 ? "M" : "L"}${toX(i).toFixed(1)} ${toY(v).toFixed(1)}`,
    )
    .join(" ");
  const smoothPath = smoothed
    .map(
      (v, i) =>
        `${i === 0 ? "M" : "L"}${toX(i).toFixed(1)} ${toY(v).toFixed(1)}`,
    )
    .join(" ");

  return (
    <figure
      data-testid="score-illustration"
      className="flex flex-col gap-2.5 rounded-card border border-dashed border-border-strong bg-surface-canvas p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge tone="neutral">
          Illustration · not this run&apos;s exact scores
        </Badge>
        <span className="text-2xs text-ink-tertiary">
          Re-analyze this VOD to save its exact 10 s scores
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-ink-secondary">
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block w-4 border-t border-dashed border-ink-secondary"
          />
          Example 10 s rank score
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block w-4 border-t-2 border-accent"
          />
          3-window rolling mean
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-full bg-accent"
          />
          Kept peak (≥ 60 s apart)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-full border-2 border-ink-secondary bg-surface-canvas"
          />
          Suppressed (&lt; 60 s from taller peak)
        </span>
      </div>

      <div
        role="img"
        aria-label="Conceptual illustration showing how 3-window smoothing and 60-second non-max suppression keep two well-spaced peaks at 20 s and 100 s while suppressing a shorter peak at 50 s. Not measured from this analysis."
        className="relative h-36 w-full overflow-hidden rounded-control border border-border-subtle bg-surface-panel"
      >
        <svg
          aria-hidden="true"
          focusable="false"
          viewBox={`0 0 ${VIEW_W} ${height}`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full"
        >
          <line
            x1={0}
            x2={VIEW_W}
            y1={zeroY}
            y2={zeroY}
            className="stroke-border-strong"
            strokeDasharray="3 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          <path
            d={rawPath}
            className="fill-none stroke-ink-secondary/75"
            strokeWidth={1.2}
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d={smoothPath}
            className="fill-none stroke-accent"
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>

        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-1.5 left-1.5 flex flex-col justify-between text-[10px] leading-none text-ink-tertiary tabular-nums"
        >
          <span>+3.4</span>
          <span>−0.5</span>
        </div>

        {keptIndices.map((idx) => (
          <span
            key={`k-${idx}`}
            aria-hidden="true"
            style={{
              left: `${((idx + 0.5) / n) * 100}%`,
              top: `${(toY(smoothed[idx]) / height) * 100}%`,
            }}
            className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-surface-panel"
          />
        ))}
        {suppressedIndices.map((idx) => (
          <span
            key={`s-${idx}`}
            aria-hidden="true"
            style={{
              left: `${((idx + 0.5) / n) * 100}%`,
              top: `${(toY(smoothed[idx]) / height) * 100}%`,
            }}
            className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink-secondary bg-surface-panel"
          />
        ))}
      </div>

      <figcaption className="text-2xs leading-relaxed text-ink-tertiary">
        Conceptual example ({n} × {windowS} s windows): the peak at 0:50 sits 30
        s from the taller 0:20 peak and is suppressed, while 1:40 is 80 s away
        and survives. This older saved result predates per-window score storage,
        so only the real saved candidate rank scores are shown below.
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
  const edgePct = trackPx > 0 ? Math.min(12, (16 / trackPx) * 100) : 3;
  const lanes = useMemo(() => {
    const gapPct =
      trackPx > 0 ? ((RANK_LABEL_SLOT_PX + 4) / trackPx) * 100 : 4.5;
    return rankLabelLanes(shownTop, span, { gapPct, edgePct });
  }, [shownTop, span, trackPx, edgePct]);

  const hiddenPillCount = shownTop.filter(
    (c) => !lanes.has(c.candidate_id),
  ).length;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-secondary">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-full bg-accent"
            />
            Top 10 ranked clips (click any rank or card below to open in
            Results)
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

        {/* Top 10 candidate spans & non-colliding clickable rank pills */}
        {shownTop.map((candidate) => {
          const { leftPct, widthPct } = spanGeometry(candidate, span);
          const centerPct = clamp(
            leftPct + widthPct / 2,
            edgePct,
            100 - edgePct,
          );
          const lane = lanes.get(candidate.candidate_id);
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
              {lane !== undefined && (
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
              )}
            </div>
          );
        })}
      </div>
      <TimeRuler span={span} />

      {hiddenPillCount > 0 && (
        <p className="text-2xs text-ink-tertiary">
          {hiddenPillCount} crowded rank pill
          {hiddenPillCount === 1 ? " is" : "s are"} hidden on this narrow track
          to prevent overlap — every span remains shaded above and all Top 10
          clips are listed below.
        </p>
      )}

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
