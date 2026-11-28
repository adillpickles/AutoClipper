"use client";

// A component that loads in its own chunk (#241), with a placeholder while the chunk loads and a
// retry when the chunk fails to download (#254).
//
// One lazy component is kept per loader for the whole page, so a view that has loaded once
// mounts again at once, with no placeholder flash. `React.lazy` keeps a rejected load for good,
// so a failed one is replaced by a fresh lazy component on retry; the bundler then fetches the
// failed chunk again. Only chunk-load errors show the retry: any other error is re-thrown to the
// next boundary up, so a real bug isn't reported as a download problem.

import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from "react";

// Loaders are module-level functions, so they key the cache. `ComponentType<never>` lets one
// map hold every view's props type; `lazyFor` gives each caller back its own type.
type Loader = () => Promise<ComponentType<never>>;

interface CachedLazy {
  component: ComponentType<never>;
  failed: boolean;
}

const lazyCache = new Map<Loader, CachedLazy>();

/** The page's lazy component for `load`, made afresh if there is none yet or it failed. */
function lazyFor<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  const key = load as Loader;
  const cached = lazyCache.get(key);
  if (cached && !cached.failed) return cached.component as ComponentType<P>;
  const entry: CachedLazy = { component: () => null, failed: false };
  entry.component = lazy(() =>
    load().then(
      (loaded) => ({ default: loaded }),
      (error: unknown) => {
        entry.failed = true;
        throw error;
      },
    ),
  ) as ComponentType<never>;
  lazyCache.set(key, entry);
  return entry.component as ComponentType<P>;
}

/**
 * Whether `error` is a failed chunk download. Webpack and Turbopack throw a `ChunkLoadError`;
 * a native `import()` throws a `TypeError` whose message names the module script.
 */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "ChunkLoadError") return true;
  return (
    error instanceof TypeError &&
    /dynamically imported module|importing a module script failed/i.test(
      error.message,
    )
  );
}

class ChunkBoundary extends Component<
  { failure: ReactNode; children: ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    if (isChunkLoadError(error)) {
      console.error("A lazily loaded view failed to download", error, info);
    }
  }

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    // Not a download problem: let the next boundary up handle it.
    if (!isChunkLoadError(error)) throw error;
    return this.props.failure;
  }
}

/**
 * Render `children(Loaded)` once `load` resolves: `fallback` while it loads, and
 * `failure(retry)` if its chunk fails to download.
 */
export function LazyView<P extends object>({
  load,
  fallback,
  failure,
  children,
}: {
  /** Module-level loader, e.g. `() => import("./x").then((m) => m.X)`. */
  load: () => Promise<ComponentType<P>>;
  fallback: ReactNode;
  failure: (retry: () => void) => ReactNode;
  children: (Loaded: ComponentType<P>) => ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const [Loaded, setLoaded] = useState(() => lazyFor(load));
  const retry = useCallback(() => {
    setLoaded(() => lazyFor(load));
    setAttempt((current) => current + 1);
  }, [load]);
  return (
    <ChunkBoundary key={attempt} failure={failure(retry)}>
      <Suspense fallback={fallback}>{children(Loaded)}</Suspense>
    </ChunkBoundary>
  );
}
