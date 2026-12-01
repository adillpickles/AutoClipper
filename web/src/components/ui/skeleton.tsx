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
      {/* Laid out like the editor: its 56/64px top bar with Reset and Export, the menus over
          the 9:16 canvas, the tool strip (a bottom bar on a phone) and the timeline. */}
      <div aria-busy="true" aria-label={label} className="flex flex-1 flex-col">
        <div className="flex h-14 items-center gap-2 pr-3 pl-1.5 sm:h-16 sm:gap-3 sm:pr-6 sm:pl-4">
          <Skeleton className="size-9 rounded-pill" />
          <Skeleton className="h-5 w-56 max-w-[40%]" />
          <span className="flex-1" />
          <Skeleton className="h-10 w-10 rounded-pill sm:w-24" />
          <Skeleton className="h-10 w-24 rounded-pill sm:w-32" />
        </div>
        <div className="flex min-h-0 flex-1">
          <div className="flex flex-1 flex-col items-center gap-3 px-4 py-3">
            <div className="flex gap-2">
              <Skeleton className="h-8 w-36 rounded-pill" />
              <Skeleton className="h-8 w-20 rounded-pill" />
              <Skeleton className="h-8 w-32 rounded-pill" />
            </div>
            <div
              aria-hidden="true"
              className="aspect-[9/16] h-[min(58svh,560px)] rounded-card bg-surface-media motion-safe:animate-pulse"
            />
          </div>
          <div className="flex w-16 flex-col items-center gap-4 pt-3 max-sm:hidden">
            <Skeleton className="size-9" />
            <Skeleton className="size-9" />
          </div>
        </div>
        <div className="flex flex-col gap-3 border-t border-border-subtle px-4 py-3 max-sm:pb-16">
          <Skeleton className="h-6 w-64 max-w-full self-center" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      </div>
    </div>
  );
}
