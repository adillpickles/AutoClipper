import { useCallback, useSyncExternalStore } from "react";

/**
 * Whether the CSS media `query` matches, updating as it changes. The server (and a browser
 * without `matchMedia`) answers `fallback`, so pick the value the first paint should use.
 */
export function useMediaQuery(query: string, fallback = false): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === "undefined" || !window.matchMedia) return () => {};
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () =>
      typeof window === "undefined" || !window.matchMedia
        ? fallback
        : window.matchMedia(query).matches,
    () => fallback,
  );
}

/** Below Tailwind's `sm` breakpoint (640px): a phone. */
export const PHONE_QUERY = "(max-width: 639px)";
