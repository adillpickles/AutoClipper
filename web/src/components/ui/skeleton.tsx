export function Skeleton({ className = "" }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`rounded-control bg-surface-control motion-safe:animate-pulse ${className}`}
    />
  );
}

export function ClipEditorSkeleton({
  heading = "h1",
  label = "Loading the clip editor…",
}: {
  heading?: "h1" | "none";
  label?: string;
}) {
  return (
    <div className="flex min-h-dvh flex-col">
      <div role="status" aria-live="polite" className="sr-only">
        {heading === "h1" ? <h1>{label}</h1> : <span>{label}</span>}
      </div>
      <div aria-busy="true" aria-label={label} className="flex flex-1 flex-col">
        <div className="flex h-12 items-center gap-3 px-3">
          <Skeleton className="size-8 rounded-pill" />
          <Skeleton className="h-4 w-56 max-w-[50%]" />
          <span className="flex-1" />
          <Skeleton className="h-8 w-20 rounded-pill" />
        </div>
        <div className="flex flex-1 flex-col items-center gap-3 px-4 py-3">
          <div className="flex gap-2">
            <Skeleton className="h-8 w-40 rounded-pill" />
            <Skeleton className="h-8 w-20 rounded-pill" />
            <Skeleton className="h-8 w-36 rounded-pill" />
          </div>
          <div
            aria-hidden="true"
            className="aspect-[9/16] h-[min(68svh,560px)] rounded-card bg-surface-media motion-safe:animate-pulse"
          />
        </div>
        <div className="flex flex-wrap gap-3 border-t border-border-subtle px-4 py-3">
          <Skeleton className="h-8 w-72 max-w-full" />
          <Skeleton className="h-8 w-72 max-w-full" />
        </div>
      </div>
    </div>
  );
}
