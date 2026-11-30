import { SCORE_TEXT, scoreTone } from "@/lib/score";

import styles from "./now-playing.module.css";

/** A top moment's rank in the accent pill used on the track, the bar and the list. */
export function RankBadge({
  rank,
  className = "",
}: {
  rank: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-pill bg-accent px-1 text-2xs font-bold text-accent-ink tabular-nums ${className}`}
    >
      {rank}
    </span>
  );
}

/** A display score (0–100) in its tone's colour, read as "Score 97". */
export function MomentScore({
  value,
  className = "",
}: {
  value: number | undefined;
  className?: string;
}) {
  if (value === undefined) return null;
  return (
    <span
      className={`font-bold tabular-nums ${SCORE_TEXT[scoreTone(value)]} ${className}`}
    >
      <span className="sr-only">Score </span>
      {value}
    </span>
  );
}

/** Three bouncing bars: the player is playing this moment (still under reduced motion). */
export function PlayingBars({ className = "" }: { className?: string }) {
  return (
    <span aria-hidden="true" className={`${styles.bars} ${className}`}>
      <span />
      <span />
      <span />
    </span>
  );
}
