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
    <div className="flex flex-col">
      <div role="status" aria-live="polite" className="sr-only">
        {heading === "h1" ? <h1>{label}</h1> : <span>{label}</span>}
      </div>
      <div aria-busy="true" aria-label={label} className="flex flex-col gap-8">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-4 w-60 max-w-full" />
          <Skeleton className="h-8 w-2/3 max-w-lg" />
        </div>

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="flex flex-col gap-4 lg:col-span-7">
            <div
              aria-hidden="true"
              className="aspect-video w-full rounded-large bg-surface-media motion-safe:animate-pulse"
            />
            <div className="flex flex-wrap gap-2">
              <Skeleton className="h-10 w-32" />
              <Skeleton className="h-10 w-40" />
              <Skeleton className="h-10 w-36" />
            </div>
          </div>
          <div className="flex flex-col gap-5 rounded-large bg-surface-panel p-5 sm:p-6 lg:col-span-5">
            <div className="flex items-center justify-between gap-2">
              <Skeleton className="h-6 w-32" />
              <Skeleton className="h-9 w-16" />
            </div>
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        </div>
      </div>
    </div>
  );
}
