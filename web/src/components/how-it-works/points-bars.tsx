"use client";

// How one piece's readings become its score, as one picture: a row per signal ("7.4/s vs usual
// 4.9/s → +0.73", with its points as a bar), then the score as the same bars joined end to end,
// and the sum under it in the bars' colors. Every bar shares one scale, so the parts visibly add
// up.

import type { Explanation } from "@/lib/how-it-works";
import {
  fixed,
  louderWords,
  scorePoints,
  type PieceMath,
  type PointPart,
} from "@/lib/how-it-works-math";

const TONE = { chat: "bg-signal", voice: "bg-loudness" } as const;
const INK = { chat: "text-signal", voice: "text-loudness" } as const;

function chatRate(value: number): string {
  return `${fixed(value, value < 10 ? 1 : 0)}/s`;
}

/** Where a signal's points come from, in a few words: "Chat 7.4/s vs usual 4.9/s". */
function reading(part: PointPart, math: PieceMath): string {
  if (part.kind === "chat") {
    const chat = math.chat!;
    if (chat.value === null || chat.z === null) return "Chat: no reading";
    return `Chat ${chatRate(chat.value)} vs usual ${chatRate(chat.mean)}`;
  }
  const voice = math.loudness!;
  if (voice.z === null) return "Voice: no reading";
  return `Voice ${louderWords(voice.value, voice.mean)}`;
}

/** A bar on the shared scale. */
function Track({
  segments,
}: {
  segments: { from: number; to: number; tone: string }[];
}) {
  return (
    <span
      aria-hidden="true"
      className="relative block h-2.5 w-full overflow-hidden rounded-full bg-surface-control"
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
          <span className="text-sm text-ink-primary">
            {reading(part, math)} →{" "}
            <span className={`font-semibold tabular-nums ${INK[part.kind]}`}>
              {part.shown}
            </span>
          </span>
          <Track
            segments={[
              { from: zero, to: at(part.points), tone: TONE[part.kind] },
            ]}
          />
        </span>
      ))}
      {points.parts.length > 0 && (
        <span className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink-primary">Score</span>
          <Track
            segments={points.parts.map((p) => ({
              from: at(p.from),
              to: at(p.to),
              tone: TONE[p.kind],
            }))}
          />
          <span
            className="text-sm text-ink-secondary tabular-nums"
            data-testid="score-sum"
          >
            {points.parts.map((p, i) => (
              <span key={p.kind}>
                {i > 0 && " + "}
                <span className={INK[p.kind]}>
                  {p.kind} {p.shown}
                </span>
              </span>
            ))}{" "}
            ={" "}
            <span className="font-semibold text-accent">
              {points.shownTotal}
            </span>
          </span>
        </span>
      )}
      <span className="text-2xs text-ink-tertiary">
        1 point = a typical swing above usual
      </span>
    </span>
  );
}
