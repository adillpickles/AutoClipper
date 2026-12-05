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
import { useEffect, useMemo, useState, type MouseEvent } from "react";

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
  formatRankScore,
  windowedActivityPaths,
  type SavedScoreCurve,
  type SignalStats,
  type WindowStrip,
} from "@/lib/how-it-works";
import { CONCEPT_ILLUSTRATION } from "@/lib/how-it-works-data";
import { titleFor } from "@/lib/reason";

const NO_CHAT_HATCH =
  "bg-[repeating-linear-gradient(135deg,var(--color-signal)_0_1px,transparent_1px_6px)]";

function fmtSigned(value: number): string {
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  const formatted =
    abs >= 0.05 ? abs.toFixed(1) : formatRankScore(abs).replace(/^-/, "");
  return value < 0 ? `−${formatted}` : `+${formatted}`;
}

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

/**
 * Pick non-overlapping direct-tap hit targets on a chart plot so crowded VODs never stack
 * dozens of 20 px targets on top of one another. Always retains `selectedId` first, then
 * higher-priority markers (e.g. kept/higher-scoring peaks). Every marker stays visible in the
 * chart graphic and reachable via `MarkerInspectorBar`.
 */
function selectNonOverlappingPlotTargets<T>({
  items,
  getId,
  getPct,
  priority,
  selectedId,
  trackPx,
  minGapPx = 24,
}: {
  items: readonly T[];
  getId: (item: T) => string;
  getPct: (item: T) => number;
  priority: (item: T) => number;
  selectedId: string | null;
  trackPx: number;
  minGapPx?: number;
}): { targets: T[]; hiddenCount: number } {
  if (items.length === 0) return { targets: [], hiddenCount: 0 };
  const minGapPct = trackPx > 0 ? (minGapPx / trackPx) * 100 : 6.5;
  const ordered = [...items].sort((a, b) => {
    const aSel = getId(a) === selectedId ? 1 : 0;
    const bSel = getId(b) === selectedId ? 1 : 0;
    if (aSel !== bSel) return bSel - aSel;
    return priority(b) - priority(a);
  });
  const chosen: Array<{ item: T; pct: number }> = [];
  for (const item of ordered) {
    const pct = getPct(item);
    const collides = chosen.some((c) => Math.abs(c.pct - pct) < minGapPct);
    if (!collides || getId(item) === selectedId) {
      chosen.push({ item, pct });
    }
  }
  chosen.sort((a, b) => a.pct - b.pct);
  return {
    targets: chosen.map((c) => c.item),
    hiddenCount: items.length - chosen.length,
  };
}

/**
 * Compact keyboard- and touch-friendly marker inspector (`Prev` · `<select>` · `Next` · `Clear`),
 * placed OUTSIDE `role="img"` so a long VOD uses 3–4 tab stops instead of hundreds.
 */
function MarkerInspectorBar({
  items,
  selectedId,
  onSelect,
  kindPlural,
  placeholderVerb,
  selectAriaLabel,
  prevAriaLabel,
  nextAriaLabel,
  testIdPrefix,
}: {
  items: readonly { id: string; label: string }[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  kindPlural: string;
  placeholderVerb: string;
  selectAriaLabel: string;
  prevAriaLabel: string;
  nextAriaLabel: string;
  testIdPrefix: string;
}) {
  if (items.length === 0) return null;
  const currentIdx =
    selectedId !== null ? items.findIndex((i) => i.id === selectedId) : -1;

  const step = (delta: -1 | 1) => {
    if (items.length === 0) return;
    if (currentIdx === -1) {
      onSelect(delta === 1 ? items[0].id : items[items.length - 1].id);
      return;
    }
    const nextIdx = (currentIdx + delta + items.length) % items.length;
    onSelect(items[nextIdx].id);
  };

  return (
    <div
      data-testid={`${testIdPrefix}-controls`}
      className="flex flex-col gap-1.5 sm:flex-row sm:items-center"
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label={prevAriaLabel}
          data-testid={`${testIdPrefix}-prev`}
          onClick={() => step(-1)}
          className={`inline-flex h-9 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-surface-control px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-elevated hover:text-ink-primary ${FOCUS_RING}`}
        >
          ← Prev
        </button>
        <button
          type="button"
          aria-label={nextAriaLabel}
          data-testid={`${testIdPrefix}-next`}
          onClick={() => step(1)}
          className={`inline-flex h-9 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-surface-control px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-elevated hover:text-ink-primary ${FOCUS_RING}`}
        >
          Next →
        </button>
        {currentIdx >= 0 && (
          <button
            type="button"
            data-testid={`${testIdPrefix}-clear`}
            onClick={() => onSelect(null)}
            className={`ml-auto inline-flex h-9 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-surface-canvas px-2.5 text-xs text-ink-tertiary transition-colors hover:bg-surface-control hover:text-ink-primary sm:ml-0 ${FOCUS_RING}`}
          >
            Clear
          </button>
        )}
      </div>
      <select
        aria-label={selectAriaLabel}
        data-testid={`${testIdPrefix}-select`}
        value={currentIdx >= 0 ? (selectedId ?? "") : ""}
        onChange={(event) => onSelect(event.target.value || null)}
        className={`h-9 w-full min-w-0 flex-1 rounded-control border border-border-subtle bg-surface-control py-0 pr-7 pl-2.5 text-xs text-ink-primary tabular-nums ${FOCUS_RING}`}
      >
        <option value="">
          {placeholderVerb} ({items.length} {kindPlural} in view)…
        </option>
        {items.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </select>
    </div>
  );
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
                      {formatRankScore(cell.rankScore)}
                      {cell.isKeptPeak ? " ●" : cell.isPeak ? " ○" : ""}
                    </span>
                  ) : (
                    <span className="whitespace-nowrap">
                      {formatTime(cell.startS)}–{formatTime(cell.endS)}
                    </span>
                  )}
                  {cell.overlapsViewerMoment && (
                    <span className="whitespace-nowrap text-accent-soft-ink">
                      {strip.hasSourceViewerMoments
                        ? "Viewer clipped"
                        : "Clip-backed"}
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
            Per-window rank score (● kept snapped peak, ○ suppressed)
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

// --- Step 2: Real signals curve + source viewer-clip moments (or legacy clip-backed markers) ----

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
  const [trackRef, trackPx] = useElementWidth();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const useSourceMoments = stats.hasSourceViewerMoments;

  // Unified marker list for visual rendering, plot tap targeting, and compact Prev/Select/Next bar.
  const markers = useMemo(() => {
    if (useSourceMoments) {
      return stats.viewerMoments.map((vm, pos) => ({
        id: vm.id,
        midS: vm.midS,
        startS: vm.startS,
        endS: vm.endS,
        priority: vm.nClips * 100 + vm.overlappingCandidates.length,
        selectLabel: `${pos + 1}. ${formatTime(vm.startS)}–${formatTime(vm.endS)} · ${vm.nClips} clip${vm.nClips === 1 ? "" : "s"}${
          vm.overlappingCandidates.length > 0
            ? ` · ${vm.overlappingCandidates.map((c) => `#${c.rank}`).join(", ")}`
            : " · unmerged"
        }`,
        ariaLabel: `Viewer-clip moment ${pos + 1}, ${formatTime(vm.startS)} to ${formatTime(vm.endS)}, ${vm.nClips} viewer clip${vm.nClips === 1 ? "" : "s"}`,
      }));
    }
    return stats.clipBackedCandidates.map((m) => ({
      id: m.candidateId,
      midS: m.midS,
      startS: m.startS,
      endS: m.endS,
      priority: 1000 - m.rank,
      selectLabel: `#${m.rank} · ${formatTime(m.startS)}–${formatTime(m.endS)} · ${m.nViewerClips} clip${m.nViewerClips === 1 ? "" : "s"}`,
      ariaLabel: `Clip-backed candidate #${m.rank}, candidate span ${formatTime(m.startS)} to ${formatTime(m.endS)}, ${m.nViewerClips} overlapping viewer clip${m.nViewerClips === 1 ? "" : "s"}`,
    }));
  }, [useSourceMoments, stats.viewerMoments, stats.clipBackedCandidates]);

  const selectedViewerMoment = useMemo(
    () =>
      useSourceMoments
        ? (stats.viewerMoments.find((m) => m.id === selectedId) ?? null)
        : null,
    [useSourceMoments, stats.viewerMoments, selectedId],
  );
  const selectedClipBacked = useMemo(
    () =>
      !useSourceMoments
        ? (stats.clipBackedCandidates.find(
            (m) => m.candidateId === selectedId,
          ) ?? null)
        : null,
    [useSourceMoments, stats.clipBackedCandidates, selectedId],
  );
  const selectedCandidate = useMemo(
    () =>
      selectedClipBacked
        ? (result.candidates.find(
            (c) => c.candidate_id === selectedClipBacked.candidateId,
          ) ?? null)
        : null,
    [result.candidates, selectedClipBacked],
  );

  const activeMarkerId =
    selectedViewerMoment?.id ?? selectedClipBacked?.candidateId ?? null;

  const { targets: plotTargets } = useMemo(
    () =>
      selectNonOverlappingPlotTargets({
        items: markers,
        getId: (m) => m.id,
        getPct: (m) => clamp(pctOf(m.midS, span), 2, 98),
        priority: (m) => m.priority,
        selectedId: activeMarkerId,
        trackPx,
      }),
    [markers, span, activeMarkerId, trackPx],
  );

  const inspectorItems = useMemo(
    () => markers.map((m) => ({ id: m.id, label: m.selectLabel })),
    [markers],
  );

  const handlePlotClick = (event: MouseEvent<HTMLDivElement>) => {
    if (markers.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    const clickS = span.startS + frac * (span.endS - span.startS);
    let nearest = markers[0];
    let bestDist = Math.abs(nearest.midS - clickS);
    for (const marker of markers) {
      const dist = Math.abs(marker.midS - clickS);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = marker;
      }
    }
    setSelectedId(nearest.id);
  };

  const selectedSpanGeom = useMemo(() => {
    const active = selectedViewerMoment ?? selectedClipBacked;
    if (!active) return null;
    return spanGeometry({ start_s: active.startS, end_s: active.endS }, span);
  }, [selectedViewerMoment, selectedClipBacked, span]);

  const unmergedMomentCount = useSourceMoments
    ? stats.viewerMoments.filter((m) => m.overlappingCandidates.length === 0)
        .length
    : 0;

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
            {useSourceMoments
              ? `Viewer-clip moments (${stats.viewerMoments.length} in view)`
              : `Clip-backed candidates (${stats.clipBackedCandidates.length} in view, legacy fallback)`}
          </span>
        </div>
      </div>

      {/* Outer chart wrapper: visual layer has role="img" with NO interactive controls inside it. */}
      <div
        ref={trackRef}
        data-testid="signals-curve-chart"
        className="relative h-40 w-full overflow-hidden rounded-card border border-border-subtle bg-surface-canvas sm:h-44"
      >
        <div
          role="img"
          aria-label={stats.spanSummary}
          data-testid="signals-curve-image"
          className="pointer-events-none absolute inset-0"
        >
          <RangeOverlayBands rangeWindow={rangeWindow} span={span} />
          <WindowedActivityLayer
            activity={result.activity}
            durationS={durationS}
            span={span}
          />

          {/* Selected viewer moment or candidate interval highlight */}
          {selectedSpanGeom && (
            <span
              aria-hidden="true"
              style={{
                left: `${selectedSpanGeom.leftPct}%`,
                width: `${Math.max(selectedSpanGeom.widthPct, 0.8)}%`,
              }}
              className="absolute inset-y-0 border-x border-accent bg-accent/20"
            />
          )}

          {/* Visual markers for EVERY moment/candidate in view */}
          {markers.map((marker) => {
            const leftPct = clamp(pctOf(marker.midS, span), 2, 98);
            const active = activeMarkerId === marker.id;
            return (
              <span
                key={`vis-${marker.id}`}
                aria-hidden="true"
                style={{ left: `${leftPct}%` }}
                className="absolute top-0 bottom-0 -translate-x-1/2"
              >
                <span
                  className={`absolute top-4 bottom-0 left-1/2 w-px -translate-x-1/2 ${
                    active ? "bg-accent" : "bg-accent/45"
                  }`}
                />
                <span
                  className={`absolute top-1 left-1/2 -translate-x-1/2 text-[11px] leading-none transition-transform ${
                    active ? "scale-125 text-ink-primary" : "text-accent"
                  }`}
                >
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

        {/* Direct pointer/tap overlay OUTSIDE role="img"; tabIndex=-1 avoids hundreds of tab stops. */}
        {markers.length > 0 && (
          <div
            onClick={handlePlotClick}
            className="absolute inset-0 cursor-pointer"
          >
            {plotTargets.map((marker) => {
              const leftPct = clamp(pctOf(marker.midS, span), 2, 98);
              const active = activeMarkerId === marker.id;
              return (
                <button
                  key={marker.id}
                  type="button"
                  tabIndex={-1}
                  data-testid={
                    useSourceMoments
                      ? "viewer-moment-marker"
                      : "clip-backed-marker"
                  }
                  aria-pressed={active}
                  aria-label={marker.ariaLabel}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedId(marker.id);
                  }}
                  style={{ left: `${leftPct}%` }}
                  className="absolute top-0 bottom-0 w-6 -translate-x-1/2 cursor-pointer bg-transparent"
                />
              );
            })}
          </div>
        )}
      </div>
      <TimeRuler span={span} />

      {/* Compact keyboard + touch inspector OUTSIDE role="img" */}
      <MarkerInspectorBar
        items={inspectorItems}
        selectedId={activeMarkerId}
        onSelect={setSelectedId}
        kindPlural={
          useSourceMoments ? "viewer moments" : "clip-backed candidates"
        }
        placeholderVerb="Inspect"
        selectAriaLabel={
          useSourceMoments
            ? "Inspect a viewer-clip moment"
            : "Inspect a clip-backed candidate"
        }
        prevAriaLabel={
          useSourceMoments
            ? "Previous viewer-clip moment"
            : "Previous clip-backed candidate"
        }
        nextAriaLabel={
          useSourceMoments
            ? "Next viewer-clip moment"
            : "Next clip-backed candidate"
        }
        testIdPrefix="signals-marker"
      />

      {/* Live readout for the selected viewer moment or legacy clip-backed candidate */}
      <div
        aria-live="polite"
        data-testid="signals-marker-readout"
        className="rounded-control border border-border-subtle bg-surface-canvas px-3 py-2 text-2xs text-ink-secondary"
      >
        {selectedViewerMoment ? (
          <span className="tabular-nums">
            <strong className="font-medium text-ink-primary">
              Viewer-clip moment #{selectedViewerMoment.index + 1}
            </strong>{" "}
            · {formatTime(selectedViewerMoment.startS)}–
            {formatTime(selectedViewerMoment.endS)} (
            {selectedViewerMoment.nClips} viewer clip
            {selectedViewerMoment.nClips === 1 ? "" : "s"} merged at ≤ 5 s gap).{" "}
            {selectedViewerMoment.overlappingCandidates.length > 0 ? (
              <>
                Overlaps returned candidate
                {selectedViewerMoment.overlappingCandidates.length === 1
                  ? ""
                  : "s"}
                :{" "}
                {selectedViewerMoment.overlappingCandidates
                  .map(
                    (c) =>
                      `#${c.rank} (${formatTime(c.startS)}–${formatTime(c.endS)}, ${c.source})`,
                  )
                  .join("; ")}
                .
              </>
            ) : (
              "Did not overlap any returned candidate."
            )}
          </span>
        ) : selectedClipBacked ? (
          <span className="tabular-nums">
            <strong className="font-medium text-ink-primary">
              Clip-backed candidate #{selectedClipBacked.rank}
              {selectedCandidate ? ` · ${titleFor(selectedCandidate)}` : ""}
            </strong>{" "}
            — candidate span {formatTime(selectedClipBacked.startS)}–
            {formatTime(selectedClipBacked.endS)} (
            {selectedClipBacked.nViewerClips} overlapping viewer clip
            {selectedClipBacked.nViewerClips === 1 ? "" : "s"}; source:{" "}
            {selectedClipBacked.source}). Original Twitch clip offsets were not
            saved separately on this older result.
          </span>
        ) : useSourceMoments ? (
          stats.viewerMoments.length > 0 ? (
            <span>
              Each <span className="text-accent">◆</span> marks a merged Twitch
              viewer-clip moment (independent of returned candidates). Use Prev
              / Next, the selector, or tap the chart to inspect any moment.
            </span>
          ) : (
            <span>No merged viewer-clip moments fall inside this span.</span>
          )
        ) : stats.clipBackedCandidates.length > 0 ? (
          <span>
            This older result predates saved source viewer moments, so{" "}
            <span className="text-accent">◆</span> marks clip-backed candidates
            at candidate spans. Use Prev / Next, the selector, or tap the chart
            to inspect them.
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
            {useSourceMoments
              ? "Merged viewer moments & VOD clips"
              : "Clip-backed candidates & VOD clips"}
          </dt>
          <dd className="mt-0.5 text-sm font-medium text-ink-primary tabular-nums">
            {useSourceMoments
              ? `${stats.viewerMoments.length} viewer moment${stats.viewerMoments.length === 1 ? "" : "s"} in span`
              : `${stats.clipBackedCandidates.length} clip-backed candidate${stats.clipBackedCandidates.length === 1 ? "" : "s"} in span`}
          </dd>
          <p className="text-2xs text-ink-tertiary tabular-nums">
            VOD total:{" "}
            {stats.nViewerClipsTotal === null
              ? "Unavailable"
              : stats.nViewerClipsTotal === 0
                ? "None yet"
                : `${stats.nViewerClipsTotal.toLocaleString("en-US")} viewer clips`}
            {unmergedMomentCount > 0
              ? ` · ${unmergedMomentCount} outside returned candidates`
              : ""}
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
  const [trackRef, trackPx] = useElementWidth();
  const [selectedPeakIdx, setSelectedPeakIdx] = useState<number | null>(null);
  const spanLen = Math.max(1, span.endS - span.startS);
  const padTop = 16;
  const padBottom = 14;
  const height = 148;
  const scoreRange = Math.max(1e-9, curve.maxScore - curve.minScore);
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
  const visibleSmoothedMaxima = useMemo(
    () =>
      curve.smoothedPeakIndices
        .map((idx) => curve.points[idx])
        .filter((p) => p && p.midS >= span.startS && p.midS <= span.endS),
    [curve.smoothedPeakIndices, curve.points, span.startS, span.endS],
  );

  const selectedPeak = useMemo(
    () => visiblePeaks.find((p) => p.windowIndex === selectedPeakIdx) ?? null,
    [visiblePeaks, selectedPeakIdx],
  );

  const selectedId =
    selectedPeak !== null ? String(selectedPeak.windowIndex) : null;

  const { targets: plotTargets, hiddenCount: hiddenPlotTargets } = useMemo(
    () =>
      selectNonOverlappingPlotTargets({
        items: visiblePeaks,
        getId: (p) => String(p.windowIndex),
        getPct: (p) => clamp(pctOf(p.midS, span), 2, 98),
        priority: (p) => (p.kept ? 1e6 : 0) + p.score,
        selectedId,
        trackPx,
      }),
    [visiblePeaks, span, selectedId, trackPx],
  );

  const inspectorItems = useMemo(
    () =>
      visiblePeaks.map((peak) => ({
        id: String(peak.windowIndex),
        label: `${peak.kept ? "● Kept" : "○ Suppressed"} · ${formatTime(peak.startS)}–${formatTime(peak.endS)} · score ${formatRankScore(peak.score)}`,
      })),
    [visiblePeaks],
  );

  const handlePlotClick = (event: MouseEvent<HTMLDivElement>) => {
    if (visiblePeaks.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    const clickS = span.startS + frac * (span.endS - span.startS);
    let nearest = visiblePeaks[0];
    let bestDist = Math.abs(nearest.midS - clickS);
    for (const peak of visiblePeaks) {
      const dist = Math.abs(peak.midS - clickS);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = peak;
      }
    }
    setSelectedPeakIdx(nearest.windowIndex);
  };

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

  const selectedBlocker =
    selectedPeak && selectedPeak.suppressedByWindowIndex !== null
      ? (curve.points[selectedPeak.suppressedByWindowIndex] ?? null)
      : null;

  const movedFromSources = selectedPeak
    ? selectedPeak.snappedFromSmoothedIndices
        .filter((sIdx) => sIdx !== selectedPeak.windowIndex)
        .map((sIdx) => curve.points[sIdx])
        .filter((p): p is NonNullable<typeof p> => Boolean(p))
    : [];

  const summary = `Saved full-precision 10-second pipeline rank scores over ${formatTime(curve.rankedStartS)} to ${formatTime(curve.rankedEndS)} (${curve.points.length} windows, range ${formatRankScore(curve.minScore)} to ${formatRankScore(curve.maxScore)}): ${curve.smoothedPeakCount} smoothed local maxima snapped to ${curve.snappedPeakCount} unique snapped peak windows, ${curve.keptPeakCount} kept at least ${curve.minGapS} seconds apart, ${curve.suppressedPeakCount} suppressed.`;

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
              className="inline-block size-2 rotate-45 border border-accent bg-surface-canvas"
            />
            Smoothed maxima ({curve.smoothedPeakCount})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2.5 rounded-full bg-accent"
            />
            Kept snapped peaks ({curve.keptPeakCount})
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

      {/* Outer chart wrapper: visual layer has role="img" with NO interactive controls inside it. */}
      <div
        ref={trackRef}
        data-testid="score-curve-chart"
        className="relative h-40 w-full overflow-hidden rounded-card border border-border-subtle bg-surface-canvas"
      >
        <div
          role="img"
          aria-label={summary}
          data-testid="score-curve-image"
          className="pointer-events-none absolute inset-0"
        >
          <RangeOverlayBands rangeWindow={rangeWindow} span={span} />
          {focusGeom && (
            <span
              aria-hidden="true"
              style={{
                left: `${focusGeom.leftPct}%`,
                width: `${Math.max(focusGeom.widthPct, 0.8)}%`,
              }}
              className="absolute inset-y-0 border-x border-accent-border bg-accent-soft/50"
            />
          )}

          {/* Vertical highlight for the inspected snapped peak window */}
          {selectedPeak && (
            <span
              aria-hidden="true"
              style={{
                left: `${clamp(pctOf(selectedPeak.midS, span), 1, 99)}%`,
              }}
              className="absolute inset-y-0 w-px -translate-x-1/2 bg-accent/65"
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
            {/* Connector from original smoothed maximum to snapped raw window when selected */}
            {selectedPeak &&
              movedFromSources.map((src) => (
                <line
                  key={`snap-link-${src.windowIndex}`}
                  x1={toX(src.midS)}
                  y1={toY(src.smoothed)}
                  x2={toX(selectedPeak.midS)}
                  y2={toY(selectedPeak.score)}
                  className="stroke-accent"
                  strokeDasharray="2 2"
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
          </svg>

          {/* Numeric y-axis scale labels */}
          <div
            aria-hidden="true"
            className="absolute inset-y-1.5 left-1.5 flex flex-col justify-between text-[10px] leading-none text-ink-tertiary tabular-nums"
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
            className="absolute right-2 -translate-y-full rounded bg-surface-canvas/80 px-1 text-[10px] text-ink-tertiary tabular-nums"
          >
            0.0
          </span>

          {/* Original smoothed local maxima on the smoothed line */}
          {visibleSmoothedMaxima.map((pt) => {
            const leftPct = clamp(pctOf(pt.midS, span), 2, 98);
            const topPct = clamp((toY(pt.smoothed) / height) * 100, 8, 92);
            const isSelectedSource =
              selectedPeak?.snappedFromSmoothedIndices.includes(
                pt.windowIndex,
              ) ?? false;
            const dense = visibleSmoothedMaxima.length > 40;
            return (
              <span
                key={`smax-${pt.windowIndex}`}
                aria-hidden="true"
                style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 rotate-45 border border-accent bg-surface-canvas ${
                  isSelectedSource
                    ? "z-10 size-2.5 ring-2 ring-accent/40"
                    : dense
                      ? "size-1 opacity-70"
                      : "size-1.5"
                }`}
              />
            );
          })}

          {/* Snapped peak window dots positioned on the raw 10 s rank score curve */}
          {visiblePeaks.map((peak) => {
            const leftPct = clamp(pctOf(peak.midS, span), 2, 98);
            const topPct = clamp((toY(peak.score) / height) * 100, 8, 92);
            const active = selectedPeak?.windowIndex === peak.windowIndex;
            const dense = visiblePeaks.length > 40;
            return (
              <span
                key={`vis-peak-${peak.windowIndex}`}
                aria-hidden="true"
                style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full transition-transform ${
                  active
                    ? "z-20 size-3 ring-2 ring-ink-primary"
                    : dense
                      ? "size-1.5"
                      : "size-2.5"
                } ${
                  peak.kept
                    ? dense && !active
                      ? "bg-accent"
                      : "bg-accent ring-2 ring-surface-canvas"
                    : dense && !active
                      ? "border border-ink-secondary bg-surface-canvas"
                      : "border-2 border-ink-secondary bg-surface-canvas"
                }`}
              />
            );
          })}
        </div>

        {/* Direct pointer/tap overlay OUTSIDE role="img"; de-crowded + tabIndex=-1. */}
        {visiblePeaks.length > 0 && (
          <div
            onClick={handlePlotClick}
            className="absolute inset-0 cursor-pointer"
          >
            {plotTargets.map((peak) => {
              const leftPct = clamp(pctOf(peak.midS, span), 2, 98);
              const topPct = clamp((toY(peak.score) / height) * 100, 8, 92);
              const active = selectedPeak?.windowIndex === peak.windowIndex;
              return (
                <button
                  key={peak.windowIndex}
                  type="button"
                  tabIndex={-1}
                  data-testid={peak.kept ? "kept-peak" : "suppressed-peak"}
                  aria-pressed={active}
                  aria-label={`${peak.kept ? "Kept snapped peak" : `Suppressed snapped peak within ${curve.minGapS} s`} at window ${formatTime(peak.startS)} to ${formatTime(peak.endS)}, rank score ${formatRankScore(peak.score)}, smoothed ${formatRankScore(peak.smoothed)}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedPeakIdx(peak.windowIndex);
                  }}
                  style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                  className="absolute size-6 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full bg-transparent"
                />
              );
            })}
          </div>
        )}
      </div>
      <TimeRuler span={span} />

      {/* Compact keyboard + touch inspector OUTSIDE role="img" */}
      <MarkerInspectorBar
        items={inspectorItems}
        selectedId={selectedId}
        onSelect={(id) => setSelectedPeakIdx(id !== null ? Number(id) : null)}
        kindPlural="snapped peaks"
        placeholderVerb="Inspect"
        selectAriaLabel="Inspect a snapped peak window"
        prevAriaLabel="Previous snapped peak window"
        nextAriaLabel="Next snapped peak window"
        testIdPrefix="score-peak"
      />

      <div
        aria-live="polite"
        data-testid="score-peak-readout"
        className="rounded-control border border-border-subtle bg-surface-canvas px-3 py-2 text-2xs text-ink-secondary tabular-nums"
      >
        {selectedPeak ? (
          <span>
            <strong className="font-medium text-ink-primary">
              {selectedPeak.kept
                ? "Kept snapped peak window"
                : selectedPeak.suppressedByTie && selectedBlocker
                  ? `Suppressed snapped peak (< ${curve.minGapS} s after equal-scoring kept peak at ${formatTime(selectedBlocker.startS)}; earlier start wins ties)`
                  : selectedBlocker
                    ? `Suppressed snapped peak (< ${curve.minGapS} s from higher-scoring kept peak at ${formatTime(selectedBlocker.startS)})`
                    : `Suppressed snapped peak (< ${curve.minGapS} s from a higher-scoring or earlier equal-scoring kept peak)`}
            </strong>{" "}
            · window {formatTime(selectedPeak.startS)}–
            {formatTime(selectedPeak.endS)} · rank score{" "}
            <strong className="text-ink-primary">
              {formatRankScore(selectedPeak.score)}
            </strong>{" "}
            · smoothed {formatRankScore(selectedPeak.smoothed)}
            {movedFromSources.length > 0
              ? ` · snapped from smoothed max at ${movedFromSources.map((s) => formatTime(s.startS)).join(", ")}`
              : selectedPeak.snappedFromSmoothedIndices.includes(
                    selectedPeak.windowIndex,
                  )
                ? " · also smoothed local max"
                : ""}
            {selectedPeak.candidateIds.length > 0
              ? ` · candidate ${selectedPeak.candidateIds.join(", ")}`
              : ""}
          </span>
        ) : (
          <span>
            Saved full-precision 10 s rank scores from this run (
            {curve.points.length.toLocaleString("en-US")} windows,{" "}
            {curve.smoothedPeakCount} smoothed maxima → {curve.snappedPeakCount}{" "}
            snapped peak windows → {curve.keptPeakCount} kept). Dots sit at each
            snapped window&apos;s raw rank score; diamonds mark original
            smoothed maxima.
            {hiddenPlotTargets > 0
              ? ` Use Prev / Next or the selector above to step through all ${visiblePeaks.length} peaks.`
              : " Use Prev / Next, the selector, or tap the chart to inspect any peak."}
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
  const {
    raw,
    smoothed,
    smoothedPeakIndices,
    keptIndices,
    suppressedIndices,
    windowS,
  } = CONCEPT_ILLUSTRATION;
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
            className="inline-block size-2 rotate-45 border border-accent bg-surface-panel"
          />
          Smoothed maxima
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-full bg-accent"
          />
          Kept snapped peak (≥ 60 s apart)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block size-2.5 rounded-full border-2 border-ink-secondary bg-surface-canvas"
          />
          Suppressed (&lt; 60 s from taller/earlier peak)
        </span>
      </div>

      <div
        role="img"
        aria-label="Conceptual illustration showing how 3-window smoothing and 60-second non-max suppression keep two well-spaced snapped peaks at 20 s and 100 s while suppressing a shorter snapped peak at 50 s. Not measured from this analysis."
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

        {smoothedPeakIndices.map((idx) => (
          <span
            key={`sm-${idx}`}
            aria-hidden="true"
            style={{
              left: `${((idx + 0.5) / n) * 100}%`,
              top: `${(toY(smoothed[idx]) / height) * 100}%`,
            }}
            className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border border-accent bg-surface-panel"
          />
        ))}
        {keptIndices.map((idx) => (
          <span
            key={`k-${idx}`}
            aria-hidden="true"
            style={{
              left: `${((idx + 0.5) / n) * 100}%`,
              top: `${(toY(raw[idx]) / height) * 100}%`,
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
              top: `${(toY(raw[idx]) / height) * 100}%`,
            }}
            className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink-secondary bg-surface-panel"
          />
        ))}
      </div>

      <figcaption className="text-2xs leading-relaxed text-ink-tertiary">
        Conceptual example ({n} × {windowS} s windows): the snapped peak at 0:50
        sits 30 s from the taller 0:20 peak and is suppressed, while 1:40 is 80
        s away and survives. This older saved result predates per-window score
        storage, so only the real saved candidate rank scores are shown below.
      </figcaption>
    </figure>
  );
}

// --- Step 4: Top 10 highlighted on the activity curve -------------------------------------------

const LANE_TOP = ["top-2", "top-10", "top-[4.5rem]"];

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
