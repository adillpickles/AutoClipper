// Which API the app talks to, from build-time configuration (`NEXT_PUBLIC_*` values are inlined
// when the app is built). Kept apart from `client.ts` so the sample-mode helpers can ask without
// importing the client.

export interface ApiClientConfig {
  origin?: string;
  mode?: string;
}

/**
 * `http`: a running `autoclipper serve` at `NEXT_PUBLIC_API_ORIGIN`. `mock`: the in-browser mock
 * (the default without an origin, or `NEXT_PUBLIC_API_MODE=mock`). `sample`: the read-only real
 * analyses exported by `scripts/export_sample.py` (`NEXT_PUBLIC_API_MODE=sample`, #347).
 */
export type ApiMode = "http" | "mock" | "sample";

/** The configured API mode (see `ApiMode`). */
export function apiMode(config?: ApiClientConfig): ApiMode {
  const mode = (config?.mode ?? process.env.NEXT_PUBLIC_API_MODE ?? "")
    .trim()
    .toLowerCase();
  if (mode === "mock") return "mock";
  if (mode === "sample") return "sample";
  const origin = (
    config?.origin ??
    process.env.NEXT_PUBLIC_API_ORIGIN ??
    ""
  ).trim();
  return origin.length > 0 ? "http" : "mock";
}

/** Whether the app serves the read-only sample analyses (#347). */
export function isSampleMode(config?: ApiClientConfig): boolean {
  return apiMode(config) === "sample";
}
