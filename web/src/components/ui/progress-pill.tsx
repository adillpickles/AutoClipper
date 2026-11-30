import { CheckIcon, ClockIcon } from "./icons";
import { clampPercent } from "./progress";

/** "1st", "2nd", "3rd", "4th", "11th", "22nd". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** A rough time left: "<1 min left", "~4 min left", "~1 h 20 min left". */
export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return "<1 min left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `~${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `~${hours} h left` : `~${hours} h ${rest} min left`;
}

/** `md` for 16:9 library and channel tiles, `sm` for 9:16 clip tiles and small thumbnails. */
export type ProgressPillSize = "sm" | "md";

interface PillBase {
  size?: ProgressPillSize;
  className?: string;
}

export type ProgressPillProps =
  | (PillBase & {
      state: "running";
      /** 0–100, or null while the share isn't known yet. */
      percent: number | null;
      /** Seconds left, when there's an estimate. */
      etaS?: number | null;
      /** Text before the percentage ("Rendering"). Without it the pill reads "56% · ~4 min left". */
      label?: string;
    })
  | (PillBase & {
      state: "queued";
      /** 1-based place in line, when known. */
      position?: number | null;
      /** "Queued · 2nd in line" instead of "Queued · 2nd". */
      inLine?: boolean;
    })
  | (PillBase & { state: "done"; label?: string })
  | (PillBase & { state: "failed"; label?: string });

const PILL_BASE =
  "relative inline-flex items-center overflow-hidden rounded-pill border font-semibold whitespace-nowrap tabular-nums backdrop-blur-md";

const PILL_SIZE: Record<ProgressPillSize, string> = {
  sm: "h-6 gap-1 px-2 text-2xs [&_svg]:size-3",
  md: "h-7 gap-1.5 px-2.5 text-2xs [&_svg]:size-3.5",
};

/**
 * The status pill drawn over a thumbnail: running ("56% · ~4 min left", filled to the
 * percentage with a moving sheen), queued ("Queued · 2nd"), a done check badge, or failed.
 */
export function ProgressPill(props: ProgressPillProps) {
  const className = props.className ?? "";
  const size = props.size ?? "md";
  const PILL = `${PILL_BASE} ${PILL_SIZE[size]}`;

  if (props.state === "done") {
    const label = props.label ?? "Done";
    return (
      <span
        role="img"
        aria-label={label}
        className={`inline-flex items-center justify-center rounded-full bg-status-done text-primary-ink ${
          size === "sm" ? "size-5" : "size-6"
        } ${className}`}
      >
        <CheckIcon
          className={size === "sm" ? "size-3" : "size-3.5"}
          strokeWidth={2.75}
        />
      </span>
    );
  }

  if (props.state === "failed") {
    return (
      <span
        className={`${PILL} border-status-failed/40 bg-black/70 text-status-failed ${className}`}
      >
        <span
          aria-hidden="true"
          className="size-1.5 rounded-full bg-status-failed"
        />
        {props.label ?? "Failed"}
      </span>
    );
  }

  if (props.state === "queued") {
    const text =
      props.position && props.position > 0
        ? `Queued · ${ordinal(props.position)}${props.inLine ? " in line" : ""}`
        : "Queued";
    return (
      <span
        className={`${PILL} border-status-queued/35 bg-black/70 text-status-queued ${className}`}
      >
        <ClockIcon className="" />
        {text}
      </span>
    );
  }

  const percent = clampPercent(props.percent);
  const eta =
    props.etaS !== null && props.etaS !== undefined
      ? formatEta(props.etaS)
      : "";
  const amount = percent === null ? "Starting" : `${percent}%`;
  const text = props.label
    ? `${props.label} ${percent === null ? "" : `${percent}%`}`.trim()
    : [amount, eta].filter(Boolean).join(" · ");
  return (
    <span
      role="progressbar"
      aria-label={props.label ?? "Progress"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      aria-valuetext={text}
      className={`${PILL} border-status-running/40 bg-black/70 text-status-running ${className}`}
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 bg-status-running-soft transition-[width] duration-500 ease-out"
        style={{ width: `${percent ?? 0}%` }}
      />
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/10 to-transparent motion-safe:animate-sheen motion-reduce:hidden"
      />
      <ClockIcon className="relative" />
      <span className="relative">{text}</span>
    </span>
  );
}
