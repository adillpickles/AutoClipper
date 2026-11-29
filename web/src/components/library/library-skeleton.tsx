import { Skeleton } from "@/components/ui/skeleton";
import type { LibraryLayout } from "@/lib/library";

export const GALLERY_GRID =
  "grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";
export const CHANNEL_GRID =
  "grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";

/** Placeholder tiles, rows or channel cards in the shape of the chosen view. */
export function LibrarySkeleton({
  layout,
  label = "Loading library…",
}: {
  layout: LibraryLayout;
  label?: string;
}) {
  return (
    <div>
      <div role="status" aria-live="polite" className="sr-only">
        {label}
      </div>
      <div aria-busy="true" aria-label={label}>
        {layout === "gallery" && (
          <div aria-hidden="true" className={GALLERY_GRID}>
            {Array.from({ length: 8 }, (_, index) => (
              <div key={index} className="flex flex-col gap-2">
                <div className="aspect-video w-full overflow-hidden rounded-card">
                  <Skeleton className="size-full" />
                </div>
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            ))}
          </div>
        )}
        {layout === "all" && (
          <div aria-hidden="true" className="flex flex-col gap-1">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="flex items-center gap-4 px-2 py-2">
                <Skeleton className="aspect-video w-20 shrink-0 sm:w-24" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-4 w-2/3 max-w-sm" />
                  <Skeleton className="h-3 w-1/3 max-w-40" />
                </div>
                <Skeleton className="hidden h-3 w-24 md:block" />
                <Skeleton className="h-3 w-20" />
              </div>
            ))}
          </div>
        )}
        {layout === "channels" && (
          <div aria-hidden="true" className={CHANNEL_GRID}>
            {Array.from({ length: 8 }, (_, index) => (
              <div
                key={index}
                className="flex items-center gap-3 rounded-card bg-surface-panel p-3"
              >
                <div className="size-10 shrink-0 overflow-hidden rounded-full">
                  <Skeleton className="size-full" />
                </div>
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
