"use client";

// How one piece's readings become its score, as one picture: a row per signal (the reading
// against the stream's usual, and its points as a bar from a "usual" zero line), then the score
// as the same bars joined end to end. Every bar shares one scale, so the parts visibly add up.

import type { Explanation } from "@/lib/how-it-works";
import {
  fixed,
  louderWords,
  scorePoints,
  type PieceMath,
  type PointPart,
} from "@/lib/how-it-works-math";

const TONE = { chat: "bg-signal", voice: "bg-loudness" } as const;

function chatRate(value: number): string {
  return `${fixed(value, value < 10 ? 1 : 0)}/s`;
}

function reading(part: PointPart, math: PieceMath): string {
  if (part.kind === "chat") {
    const chat = math.chat!;
    if (chat.value === null || chat.z === null) return "Chat: no reading";
    return `Chat ${chatRate(chat.value)} · usual ${chatRate(chat.mean)}`;
  }
  const voice = math.loudness!;
  if (voice.z === null) return "Voice: no reading";
  return `Voice ${louderWords(voice.value, voice.mean)}`;
}

/** A bar on the shared scale: its segments and the zero line at "usual". */
function Track({
  segments,
  zero,
  end,
}: {
  segments: { from: number; to: number; tone: string }[];
  zero: number;
  /** A tick at the score's end. */
  end?: number;
}) {
  return (
    <span
      aria-hidden="true"
      className="relative block h-2.5 w-full rounded-full bg-surface-control"
    >
      {segments.map((s, i) => (
        <span
          key={i}
          className={`absolute inset-y-0 ${s.tone} ${s.to < s.from ? "opacity-60" : ""}`}
          style={{
            left: `${Math.min(s.from, s.to)}%`,
            width: `${Math.abs(s.to - s.from)}%`,
          }}
        />
      ))}
      <span
        className="absolute -inset-y-1 w-px bg-ink-secondary"
        style={{ left: `${zero}%` }}
      />
      {end !== undefined && (
        <span
          className="absolute -inset-y-1 w-0.5 rounded-full bg-ink-primary"
          style={{ left: `calc(${end}% - 1px)` }}
        />
      )}
    </span>
  );
}

export function PointsBars({ e, math }: { e: Explanation; math: PieceMath }) {
  const points = scorePoints(math, e.scoredFrom);
  const span = points.hi - points.lo || 1;
  const at = (v: number) => ((v - points.lo) / span) * 100;
  const zero = at(0);

  return (
    <span className="flex flex-col gap-2.5" data-testid="score-points">
      {points.parts.map((part) => (
        <span key={part.kind} className="flex flex-col gap-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="text-sm text-ink-primary">
              {reading(part, math)}
            </span>
            <span className="text-sm font-medium text-ink-primary tabular-nums">
              {part.shown}
            </span>
          </span>
          <Track
            zero={zero}
            segments={[
              { from: zero, to: at(part.points), tone: TONE[part.kind] },
            ]}
          />
        </span>
      ))}
      {points.parts.length > 0 && (
        <span className="flex flex-col gap-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="text-sm font-medium text-ink-primary">Score</span>
            <span className="text-sm font-semibold text-accent tabular-nums">
              {points.shownTotal}
            </span>
          </span>
          <Track
            zero={zero}
            end={at(points.total)}
            segments={points.parts.map((p) => ({
              from: at(p.from),
              to: at(p.to),
              tone: TONE[p.kind],
            }))}
          />
        </span>
      )}
      <span className="text-2xs text-ink-tertiary">
        1 point = one usual swing above normal
      </span>
    </span>
  );
}
