"use client";

// Where a clip's 0 to 100 number comes from. A trained model's number is the clip's place on the
// stream's own scale, and YouTube's Most replayed number is how replayed it was; the fallback's
// is its letter grades, each counting a set amount.

import { SCORE_TEXT, scoreTone } from "@/lib/score";
import {
  gradeParts,
  type ClipPick,
  type Explanation,
} from "@/lib/how-it-works";

import { SplitBar } from "./split-bar";

const PART_TONE = {
  chat: "bg-signal",
  audio: "bg-loudness",
  viewer_clips: "bg-score-high",
  most_replayed: "bg-accent",
} as const;

const COUNTS = "How much each grade counts";

/** All the clips on the stream's scale, with this one lit. */
function StreamScale({
  picks,
  pick,
  shown,
  ends,
}: {
  picks: readonly ClipPick[];
  pick: ClipPick;
  shown: number;
  /** What 0 and 100 mean. */
  ends: readonly [string, string];
}) {
  return (
    <span className="flex flex-col gap-1.5" data-testid="stream-scale">
      <span
        aria-hidden="true"
        className="relative mx-2 block h-9 border-b-2 border-border-strong"
      >
        {picks.map((p) =>
          p.displayScore === null || p.rank === pick.rank ? null : (
            <span
              key={p.rank}
              className="absolute -bottom-[5px] size-2 -translate-x-1/2 rounded-full bg-ink-tertiary"
              style={{ left: `${p.displayScore}%` }}
            />
          ),
        )}
        <span
          className="absolute -bottom-[7px] flex -translate-x-1/2 flex-col items-center gap-1"
          style={{ left: `${shown}%` }}
        >
          <span
            className={`text-label leading-none font-bold tabular-nums ${SCORE_TEXT[scoreTone(shown)]}`}
          >
            {shown}
          </span>
          <span className="size-3 rounded-full bg-primary" />
        </span>
      </span>
      <span className="flex justify-between gap-4 text-2xs text-ink-secondary">
        <span>{ends[0]}</span>
        <span className="text-right">{ends[1]}</span>
      </span>
    </span>
  );
}

export function GradePicture({ e, pick }: { e: Explanation; pick: ClipPick }) {
  if (pick.displayScore === null) return null;
  if (e.modelRating || e.scoredFrom === "most_replayed")
    return (
      <StreamScale
        picks={e.picks}
        pick={pick}
        shown={pick.displayScore}
        ends={
          e.modelRating
            ? ["0: beats 9 in 10 pieces", "100: the best piece"]
            : ["0: not replayed", "100: the most replayed part"]
        }
      />
    );
  return (
    <span className="flex flex-col gap-1.5">
      <span aria-hidden="true">{COUNTS}</span>
      <SplitBar
        label={COUNTS}
        parts={gradeParts(pick.grades).map((p) => ({
          key: p.family,
          label: `${p.label} ${p.grade}`,
          value: `${p.percent}%`,
          size: p.percent,
          tone: PART_TONE[p.family],
          note: p.reason,
        }))}
      />
    </span>
  );
}
