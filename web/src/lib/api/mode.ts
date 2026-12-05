// The single resolver for API mode and origin:
//   explicit argument (`config`) > runtime (`window.__AUTOCLIPPER_RUNTIME_CONFIG__`, used by the
//   desktop launcher #70) > build env (`NEXT_PUBLIC_API_MODE` / `NEXT_PUBLIC_API_ORIGIN`).
// Kept apart from `client.ts` so sample-mode and layout helpers can ask without importing the
// client.

export interface ApiClientConfig {
  origin?: string;
  mode?: string;
}

/** Runtime overrides injected before hydration by the standalone desktop launcher (#70). */
export interface RuntimeApiConfig {
  apiOrigin?: string;
  apiMode?: string;
}

declare global {
  interface Window {
    __AUTOCLIPPER_RUNTIME_CONFIG__?: RuntimeApiConfig;
  }
}

/**
 * `http`: a running `autoclipper serve` at the resolved API origin. `mock`: the in-browser mock
 * (the default without an origin, or `mode=mock`). `sample`: the read-only real analyses exported
 * by `scripts/export_sample.py` (`mode=sample`, #347).
 */
export type ApiMode = "http" | "mock" | "sample";

function runtimeConfig(): RuntimeApiConfig | undefined {
  if (typeof window === "undefined") return undefined;
  return window.__AUTOCLIPPER_RUNTIME_CONFIG__;
}

function configuredOrigin(config?: ApiClientConfig): string {
  const runtime = runtimeConfig();
  return (
    config?.origin ??
    runtime?.apiOrigin ??
    process.env.NEXT_PUBLIC_API_ORIGIN ??
    ""
  ).trim();
}

/** The configured API mode (explicit config > desktop runtime config > build env). */
export function apiMode(config?: ApiClientConfig): ApiMode {
  const runtime = runtimeConfig();
  const mode = (
    config?.mode ??
    runtime?.apiMode ??
    process.env.NEXT_PUBLIC_API_MODE ??
    ""
  )
    .trim()
    .toLowerCase();
  if (mode === "mock") return "mock";
  if (mode === "sample") return "sample";
  return configuredOrigin(config).length > 0 ? "http" : "mock";
}

/** Resolve the configured API origin, or `null` when the browser answers (`mock` or `sample`). */
export function resolveApiOrigin(config?: ApiClientConfig): string | null {
  if (apiMode(config) !== "http") return null;
  const origin = configuredOrigin(config);
  return origin.length > 0 ? origin : null;
}

/** Whether the app serves the read-only sample analyses (#347). */
export function isSampleMode(config?: ApiClientConfig): boolean {
  return apiMode(config) === "sample";
}

/**
 * Whether the browser answers requests itself, with no server behind it: the in-browser mock
 * (`mock`) or the read-only sample analyses (`sample`, #347; `isSampleMode` tells them apart).
 */
export function isMockMode(config?: ApiClientConfig): boolean {
  return resolveApiOrigin(config) === null;
}
