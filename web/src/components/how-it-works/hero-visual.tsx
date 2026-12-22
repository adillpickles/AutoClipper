"use client";

// The first thing on `/how-it-works` (#354): a stream's chat and voice lines draw in, the top
// peaks light up in rank order and drop into ten clip cards. Pointing at a peak or a card (or
// stepping with the arrow keys) says why it became a clip, from the real stream's numbers.

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { formatTime } from "@/lib/format";
import {
  hitMarker,
  markerRows,
  pickWhy,
  seriesPath,
  smoothSeries,
  xOf,
  type DrawnMarker,
  type Explanation,
  type Span,
} from "@/lib/how-it-works";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import { ClipExplainer } from "./clip-explainer";
import { markerTone } from "./marker-tone";
import { useElementWidth } from "./use-element-width";

interface HeroPeak {
  rank: number;
  x: number; // 0–1000
  label: string;
  time: string | null;
  fromViewers: boolean;
}

/** A made-up stream shape for when no real analysis is loaded yet: ten bumps on a calm line. */
const SHAPE_PEAKS = [
  0.08, 0.17, 0.27, 0.36, 0.47, 0.55, 0.64, 0.74, 0.83, 0.93,
];
const SHAPE_RANKS = [6, 2, 9, 4, 1, 7, 3, 10, 5, 8];

function shapeSeries(): { chat: number[]; loudness: number[] } {
  const n = 160;
  const chat: number[] = [];
  const loudness: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = i / (n - 1);
    let c = 0.16 + 0.05 * Math.sin(t * 37) + 0.04 * Math.sin(t * 91);
    let l = 0.3 + 0.06 * Math.sin(t * 53 + 1);
    SHAPE_PEAKS.forEach((p, k) => {
      const strength = 0.95 - SHAPE_RANKS[k] * 0.05;
      c += strength * Math.exp(-(((t - p) / 0.012) ** 2));
      l += strength * 0.6 * Math.exp(-(((t - p + 0.004) / 0.016) ** 2));
    });
    chat.push(Math.min(1, Math.max(0, c)));
    loudness.push(Math.min(1, Math.max(0, l)));
  }
  return { chat, loudness };
}

/**
 * What the picture draws. With a loaded result: only the series it measured and only its real
 * clips (none when nothing stood out). The made-up shape is for when no result is loaded.
 */
function useHeroData(explanation: Explanation | null) {
  return useMemo(() => {
    if (explanation) {
      const span: Span = { startS: 0, endS: explanation.durationS };
      const peaks: HeroPeak[] = explanation.picks.map((p) => ({
        rank: p.rank,
        x: xOf(p.peakS, span),
        label: `${pickWhy(p, explanation.scoredFrom)} → clip ${p.rank}`,
        time: formatTime(p.startS),
        fromViewers: p.fromViewers,
      }));
      const { chat, loudness, stepS } = explanation;
      // About 80 points across: calm enough to see the peaks at a glance.
      const points = Math.max(chat?.length ?? 0, loudness?.length ?? 0);
      const window = Math.max(1, Math.round(points / 80));
      return {
        chatPath: chat
          ? seriesPath(smoothSeries(chat, window), stepS, span, {
              area: true,
              top: 10,
            })
          : "",
        loudPath: loudness
          ? seriesPath(smoothSeries(loudness, window), stepS, span, {
              area: !chat,
              top: chat ? 45 : 10,
            })
          : "",
        peaks,
      };
    }
    const { chat, loudness } = shapeSeries();
    const span: Span = { startS: 0, endS: chat.length };
    return {
      chatPath: seriesPath(chat, 1, span, { area: true, top: 10 }),
      loudPath: seriesPath(loudness, 1, span, { top: 45 }),
      peaks: SHAPE_PEAKS.map((p, k) => ({
        rank: SHAPE_RANKS[k],
        x: p * 1000,
        label: `Chat speeds up, voice gets louder → clip ${SHAPE_RANKS[k]}`,
        time: null,
        fromViewers: false,
      })).sort((a, b) => a.rank - b.rank),
    };
  }, [explanation]);
}

const LINE_MS = 1100;
const STEP_MS = 140;
const MARKER_PX = 24;
const MARKER_TOP_PX = 32;
/** The plot keeps at least this height however many rows the markers stack into. */
export const HERO_PLOT_MIN_PX = 96;

export function HeroVisual({
  explanation,
}: {
  explanation: Explanation | null;
}) {
  const reduced = usePrefersReducedMotion();
  const { chatPath, loudPath, peaks } = useHeroData(explanation);
  const [revealed, setRevealed] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  // The clip whose step-by-step is open (a tap, a click or Enter), else none.
  const [open, setOpen] = useState<number | null>(null);
  const explainerRef = useRef<HTMLDivElement>(null);
  // After the intro, hover changes shouldn't wait for the intro's delays.
  const [settled, setSettled] = useState(false);
  const { ref: chartRef, width } = useElementWidth<HTMLDivElement>();
  const clampX = (raw: number) =>
    width > MARKER_PX
      ? Math.min(Math.max(raw, MARKER_PX / 2), width - MARKER_PX / 2)
      : raw;
  const rows = markerRows(
    peaks.map((p) => clampX((p.x / 1000) * width)),
    MARKER_PX + 2,
  );
  const rowCount = rows.length > 0 ? Math.max(...rows) + 1 : 1;
  // The legend and the marker rows get their own height above the plot.
  const stripPx = MARKER_TOP_PX + (rowCount - 1) * MARKER_PX + 12;
  const drawnMarkers: DrawnMarker[] = peaks.map((p, i) => ({
    rank: p.rank,
    xPx: clampX((p.x / 1000) * width),
    yPx: MARKER_TOP_PX + rows[i] * MARKER_PX + MARKER_PX / 2,
  }));

  // Draw in once on mount (the page remounts this for another stream).
  useEffect(() => {
    const frame = requestAnimationFrame(() => setRevealed(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  // Once everything has landed, explain clip 1.
  useEffect(() => {
    if (!revealed || peaks.length === 0) return;
    const wait = reduced ? 0 : LINE_MS + peaks.length * STEP_MS + 200;
    const timer = setTimeout(() => {
      setSettled(true);
      setActive((a) => a ?? peaks[0].rank);
    }, wait);
    return () => clearTimeout(timer);
  }, [revealed, reduced, peaks]);

  const activePeak = peaks.find((p) => p.rank === active) ?? null;
  const openPick =
    explanation && open !== null
      ? (explanation.picks.find((p) => p.rank === open) ?? null)
      : null;

  /** After a hover, the chart and readout go back to the open clip, if one is open. */
  function backToOpen() {
    if (open !== null) setActive(open);
  }

  function openClip(rank: number) {
    setActive(rank);
    if (!explanation) return;
    setOpen(rank);
    // Bring the steps into view once they're drawn.
    requestAnimationFrame(() =>
      explainerRef.current?.scrollIntoView?.({
        block: "nearest",
        behavior: reduced ? "auto" : "smooth",
      }),
    );
  }
  const delay = (i: number) => (reduced || settled ? 0 : LINE_MS + i * STEP_MS);
  const transition = reduced ? "none" : undefined;

  function nearest(fraction: number) {
    let best: HeroPeak | null = null;
    for (const p of peaks) {
      const d = Math.abs(p.x / 1000 - fraction);
      if (
        d <= 0.05 &&
        (best === null || d < Math.abs(best.x / 1000 - fraction))
      ) {
        best = p;
      }
    }
    return best;
  }

  /** The clip under the pointer: the marker drawn there (stacked markers share x), else the
   * nearest peak. */
  function clipAt(event: React.PointerEvent<HTMLDivElement>): number | null {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return null;
    const marker = hitMarker(
      drawnMarkers,
      event.clientX - box.left,
      event.clientY - box.top,
    );
    if (marker !== null) return marker;
    return nearest((event.clientX - box.left) / box.width)?.rank ?? null;
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (peaks.length === 0) return;
    const at = Math.max(
      0,
      peaks.findIndex((p) => p.rank === active),
    );
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = active === null ? 0 : Math.min(peaks.length - 1, at + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = Math.max(0, at - 1);
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = peaks.length - 1;
    }
    if (next !== null) {
      event.preventDefault();
      setActive(peaks[next].rank);
      if (open !== null) setOpen(peaks[next].rank);
    } else if (
      (event.key === "Enter" || event.key === " ") &&
      event.target === event.currentTarget
    ) {
      event.preventDefault();
      openClip(active ?? peaks[0].rank);
    }
  }

  return (
    <div
      role="group"
      aria-label="A stream's chat and voice, with its top clips. Arrow keys step through the clips; Enter shows how one was picked."
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={`flex flex-col gap-3 rounded-large ${FOCUS_RING}`}
      data-testid="hero-visual"
    >
      <div
        ref={chartRef}
        className="relative flex min-h-44 touch-none flex-col overflow-hidden rounded-large bg-surface-panel sm:min-h-56"
        onPointerMove={(event) => {
          const rank = clipAt(event);
          if (rank !== null) setActive(rank);
        }}
        onPointerDown={(event) => {
          const rank = clipAt(event);
          if (rank !== null) openClip(rank);
        }}
        onPointerLeave={backToOpen}
      >
        <div className="pointer-events-none absolute top-3 left-4 z-10 flex gap-3 text-2xs text-ink-secondary">
          {chatPath && (
            <span className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-2 rounded-full bg-signal"
              />
              Chat speed
            </span>
          )}
          {loudPath && (
            <span className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-2 rounded-full bg-loudness"
              />
              Voice loudness
            </span>
          )}
        </div>
        <div
          aria-hidden="true"
          className="shrink-0"
          style={{ height: stripPx }}
          data-testid="hero-marker-strip"
        />
        <div
          aria-hidden="true"
          className="relative flex-1 ease-out"
          style={{
            minHeight: HERO_PLOT_MIN_PX,
            clipPath:
              revealed || reduced ? "inset(0 0 0 0)" : "inset(0 100% 0 0)",
            transition: transition ?? `clip-path ${LINE_MS}ms`,
          }}
          data-testid="hero-plot"
        >
          <svg
            viewBox="0 0 1000 100"
            preserveAspectRatio="none"
            className="absolute inset-0 h-full w-full"
          >
            {chatPath && (
              <path
                d={chatPath}
                fill="var(--signal)"
                fillOpacity={0.16}
                stroke="var(--signal)"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
            )}
            {loudPath && (
              <path
                d={loudPath}
                fill={chatPath ? "none" : "var(--loudness)"}
                fillOpacity={0.16}
                stroke="var(--loudness)"
                strokeWidth={1.25}
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>
        </div>
        {peaks.map((p, i) => {
          const on = p.rank === active;
          return (
            <div
              key={p.rank}
              aria-hidden="true"
              className="pointer-events-none absolute bottom-0 flex -translate-x-1/2 flex-col items-center"
              style={{
                left: `clamp(${MARKER_PX / 2}px, ${p.x / 10}%, calc(100% - ${MARKER_PX / 2}px))`,
                top: MARKER_TOP_PX + rows[i] * MARKER_PX,
                opacity: revealed || reduced ? 1 : 0,
                transition: transition ?? `opacity 300ms ${delay(i)}ms`,
              }}
            >
              <span
                className={`flex size-6 items-center justify-center rounded-full text-2xs font-semibold transition-colors ${markerTone(
                  p,
                  on,
                )}`}
              >
                {p.rank}
              </span>
              <span
                className={`w-0.5 flex-1 transition-opacity ${on ? "opacity-100" : "opacity-50"}`}
                style={{
                  background:
                    "linear-gradient(to bottom, var(--accent), transparent)",
                }}
              />
            </div>
          );
        })}
      </div>

      <div className="flex min-h-5 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p
          aria-live="polite"
          className="text-sm text-ink-secondary"
          data-testid="hero-readout"
        >
          {activePeak
            ? activePeak.label
            : explanation && peaks.length === 0
              ? "Nothing stood out enough to make a clip."
              : " "}
        </p>
        {explanation && peaks.length > 0 && open === null && (
          <p className="text-2xs text-ink-tertiary">Tap a clip to see why.</p>
        )}
      </div>

      {openPick && explanation && (
        <div ref={explainerRef} className="scroll-mt-4">
          <ClipExplainer
            key={openPick.rank}
            explanation={explanation}
            pick={openPick}
            onClose={() => setOpen(null)}
          />
        </div>
      )}

      {peaks.length > 0 && (
        <ol
          aria-label="Top clips"
          className="grid grid-cols-5 gap-2 sm:grid-cols-10"
        >
          {peaks.map((p, i) => {
            // With a clip open, only it looks selected; a hover doesn't stick.
            const selected =
              open !== null ? open === p.rank : p.rank === active;
            return (
              <li
                key={p.rank}
                className="flex"
                style={{
                  opacity: revealed || reduced ? 1 : 0,
                  transform: revealed || reduced ? "none" : "translateY(8px)",
                  transition: reduced
                    ? "none"
                    : `opacity ${settled ? 150 : 350}ms ${settled ? 0 : delay(i) + 120}ms, transform ${settled ? 150 : 350}ms ${settled ? 0 : delay(i) + 120}ms`,
                }}
              >
                <button
                  type="button"
                  aria-label={`Clip ${p.rank}${p.time ? ` at ${p.time}` : ""}: how it was picked`}
                  aria-expanded={explanation ? open === p.rank : undefined}
                  data-selected={selected ? "true" : undefined}
                  onPointerEnter={() => setActive(p.rank)}
                  onPointerLeave={backToOpen}
                  onClick={() => openClip(p.rank)}
                  className={`flex aspect-[9/14] w-full flex-col items-center justify-center gap-0.5 rounded-card border transition-[background-color,border-color] ${FOCUS_RING} ${
                    selected
                      ? "border-accent bg-accent-soft"
                      : "border-transparent bg-surface-control hover:bg-surface-elevated"
                  }`}
                >
                  <span className="text-title font-semibold text-ink-primary">
                    {p.rank}
                  </span>
                  {p.time && (
                    <span className="text-2xs text-ink-secondary tabular-nums">
                      {p.time}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
