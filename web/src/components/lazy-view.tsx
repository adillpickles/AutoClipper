"use client";

// A component that loads in its own chunk (#241), with a placeholder while the chunk loads and a
// retry when it fails (#254). `React.lazy` keeps a rejected load for good, so a retry makes a
// fresh lazy component and remounts the boundary; the bundler fetches a failed chunk again.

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

function lazyFrom<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  return lazy(() => load().then((loaded) => ({ default: loaded })));
}

class LoadBoundary extends Component<
  { failure: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("A lazily loaded view failed to load", error, info);
  }

  render() {
    return this.state.failed ? this.props.failure : this.props.children;
  }
}

/**
 * Render `children(Loaded)` once `load` resolves: `fallback` while it loads, and
 * `failure(retry)` if loading (or rendering) it throws.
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
  const [Loaded, setLoaded] = useState(() => lazyFrom(load));
  const retry = useCallback(() => {
    setLoaded(() => lazyFrom(load));
    setAttempt((current) => current + 1);
  }, [load]);
  return (
    <LoadBoundary key={attempt} failure={failure(retry)}>
      <Suspense fallback={fallback}>{children(Loaded)}</Suspense>
    </LoadBoundary>
  );
}
