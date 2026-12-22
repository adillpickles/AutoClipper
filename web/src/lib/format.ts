/** A VOD position in seconds as `m:ss` or `h:mm:ss`. */
export function formatTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * Seconds from a typed VOD time: `h:mm:ss`, `m:ss` or plain seconds, each with optional
 * decimals on the seconds ("45:01.5"). Null when it isn't one (minutes and seconds after a
 * colon must be under 60).
 */
export function parseTime(text: string): number | null {
  const value = text.trim();
  if (!/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(value)) return null;
  const parts = value.split(":").map(Number);
  if (parts.slice(1).some((part) => part >= 60)) return null;
  const total = parts.reduce((sum, part) => sum * 60 + part, 0);
  return Number.isFinite(total) ? total : null;
}

const UTC_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const UTC_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});

/** Format a UTC ISO-8601 timestamp as a short date like `Oct 13, 2026`. */
export function formatBroadcastDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return UTC_DATE_FORMATTER.format(date);
}

/** `3 weeks ago`, in the steps YouTube uses, for a time known only that roughly. */
export function formatTimeAgo(iso: string, now: Date = new Date()): string {
  const hours = (now.getTime() - Date.parse(iso)) / 3_600_000;
  if (Number.isNaN(hours)) return iso;
  const days = Math.round(hours / 24);
  const ago = (count: number, unit: string) =>
    `${count} ${unit}${count === 1 ? "" : "s"} ago`;
  if (hours < 0.5) return "Just now";
  if (hours < 23.5) return ago(Math.round(hours), "hour");
  if (days < 14) return ago(days, "day");
  if (days < 30) return ago(Math.round(days / 7), "week");
  if (days < 360) return ago(Math.round(days / 30.44), "month");
  return ago(Math.round(days / 365.25), "year");
}

const LOCAL_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

/**
 * Format a UTC ISO-8601 timestamp as a short date in the viewer's own time zone, like
 * `Oct 13, 2026`: for when something happened here (an analysis), so an evening analysis isn't
 * dated tomorrow. A stream's date stays in UTC (`formatBroadcastDate`), as the VOD names it.
 */
export function formatLocalDate(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  // `timeZone`: another zone than the viewer's (tests pin one).
  const formatter =
    timeZone === undefined
      ? LOCAL_DATE_FORMATTER
      : new Intl.DateTimeFormat("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone,
        });
  return formatter.format(date);
}

/** Format a UTC ISO-8601 timestamp with date and time, e.g. `Oct 13, 2026 · 15:00 UTC`. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${UTC_DATE_FORMATTER.format(date)} · ${UTC_TIME_FORMATTER.format(date)} UTC`;
}

/** A stretch of time in words: "45 s", "20 min", "1 h 5 min". */
export function formatSpan(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds)) : 0;
  if (total < 60) return `${total} s`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/**
 * The part of the VOD an analysis covers, when it isn't the whole stream: "0:30:00–0:50:00
 * (20 min)", or "from 0:30:00" when the end isn't known. A range is kept inside the VOD (the
 * server clamps a requested end past it, contract § 3.1), and one covering the whole VOD, like
 * no range at all, is null.
 */
export function analysisRange(
  range:
    | { range_start_s?: number | null; range_end_s?: number | null }
    | null
    | undefined,
  vodDurationS: number | null | undefined,
): string | null {
  const start = Number.isFinite(range?.range_start_s)
    ? (range?.range_start_s ?? null)
    : null;
  const end = Number.isFinite(range?.range_end_s)
    ? (range?.range_end_s ?? null)
    : null;
  if (start === null && end === null) return null;
  const length = vodDurationS && vodDurationS > 0 ? vodDurationS : null;
  const clamp = (seconds: number) =>
    Math.max(0, length === null ? seconds : Math.min(seconds, length));
  const from = clamp(start ?? 0);
  const to = end !== null ? clamp(end) : length;
  if (to === null) return from < 1 ? null : `from ${formatTime(from)}`;
  if (to <= from || (from < 1 && length !== null && to > length - 1))
    return null;
  return `${formatTime(from)}–${formatTime(to)} (${formatSpan(to - from)})`;
}

/**
 * What a finished analysis ranked, for `analysisRange`: the result's own range (§ 4.1,
 * `analysis_range`, the requested times as the worker applied them), else the job's options
 * (an older result without it). The result leaves it out for the whole VOD.
 */
export function rankedRange(
  result: { analysis_range?: { start_s: number; end_s: number } | null },
  options:
    | { range_start_s?: number | null; range_end_s?: number | null }
    | null
    | undefined,
): { range_start_s: number | null; range_end_s: number | null } | null {
  if (result.analysis_range) {
    return {
      range_start_s: result.analysis_range.start_s,
      range_end_s: result.analysis_range.end_s,
    };
  }
  if (!options) return null;
  return {
    range_start_s: options.range_start_s ?? null,
    range_end_s: options.range_end_s ?? null,
  };
}

/** Extract the file basename from a local Windows or POSIX path, or null when unset. */
export function localFileName(path: string | null): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

/** Format a Twitch view count compactly (e.g. `4,820 views` or `12.4K views`). */
export function formatViewCount(views: number): string {
  if (!Number.isFinite(views) || views < 0) return "0 views";
  if (views >= 999_950) {
    return `${(views / 1_000_000).toFixed(1).replace(/\.0$/, "")}M views`;
  }
  if (views >= 10_000) {
    return `${(views / 1_000).toFixed(1).replace(/\.0$/, "")}K views`;
  }
  const whole = Math.floor(views);
  return `${whole.toLocaleString("en-US")} ${whole === 1 ? "view" : "views"}`;
}

/** Format a byte count compactly for upload progress and file summaries. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) {
    const rounded = Math.round(bytes);
    return rounded < 1024 ? `${rounded} B` : "1 KB";
  }
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  const decimalsFor = (v: number) => (v >= 100 ? 0 : v >= 10 ? 1 : 2);
  while (
    unitIndex < units.length - 1 &&
    Number(value.toFixed(decimalsFor(value))) >= 1024
  ) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = decimalsFor(value);
  return `${Number(value.toFixed(decimals))} ${units[unitIndex]}`;
}
