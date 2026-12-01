import { SCORE_TEXT, scoreTone } from "@/lib/score";

/**
 * The bars' keyframes, shipped with them: React puts one copy in the document's head however many
 * bars render (`href` dedupes it), so they don't depend on a global stylesheet.
 */
const BARS_KEYFRAMES =
  "@keyframes timeline-now-playing{0%,100%{transform:scaleY(.35)}50%{transform:scaleY(1)}}";

const BAR =
  "h-full w-[3px] origin-bottom rounded-[1px] bg-current motion-safe:animate-[timeline-now-playing_900ms_ease-in-out_infinite] motion-reduce:scale-y-[0.7]";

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
    <span
      aria-hidden="true"
      data-testid="playing-bars"
      className={`inline-flex h-3 items-end gap-0.5 ${className}`}
    >
      <style href="timeline-now-playing" precedence="default">
        {BARS_KEYFRAMES}
      </style>
      <span className={BAR} />
      <span className={`${BAR} [animation-delay:-300ms]`} />
      <span className={`${BAR} [animation-delay:-600ms]`} />
    </span>
  );
}
