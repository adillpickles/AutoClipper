/** A VOD position in seconds as `m:ss` or `h:mm:ss`. */
export function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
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
  return parts.reduce((total, part) => total * 60 + part, 0);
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
export function formatLocalDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return LOCAL_DATE_FORMATTER.format(date);
}

/** Format a UTC ISO-8601 timestamp with date and time, e.g. `Oct 13, 2026 · 15:00 UTC`. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${UTC_DATE_FORMATTER.format(date)} · ${UTC_TIME_FORMATTER.format(date)} UTC`;
}

/** Extract the file basename from a local Windows or POSIX path, or null when unset. */
export function localFileName(path: string | null): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : trimmed;
}

/** Format a Twitch view count compactly (e.g. `4,820 views` or `12.4K views`). */
export function formatViewCount(views: number): string {
  if (!Number.isFinite(views) || views < 0) return "0 views";
  if (views >= 1_000_000) {
    return `${(views / 1_000_000).toFixed(1).replace(/\.0$/, "")}M views`;
  }
  if (views >= 10_000) {
    return `${(views / 1_000).toFixed(1).replace(/\.0$/, "")}K views`;
  }
  return `${Math.floor(views).toLocaleString("en-US")} ${views === 1 ? "view" : "views"}`;
}

/** Format a byte count compactly for upload progress and file summaries. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${Number(value.toFixed(decimals))} ${units[unitIndex]}`;
}
