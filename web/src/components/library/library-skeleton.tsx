import { CHANNEL_ROW, GALLERY_GRID } from "@/components/library/grids";
import { Skeleton } from "@/components/ui/skeleton";
import type { LibraryLayout } from "@/lib/library";

function TileSkeleton() {
  return (
    <div className="flex flex-col gap-2">
      <div className="aspect-video w-full overflow-hidden rounded-card">
        <Skeleton className="size-full" />
      </div>
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-3 w-1/3" />
    </div>
  );
}

/** Placeholder tiles, rows or channel sections in the shape of the chosen view. */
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
              <TileSkeleton key={index} />
            ))}
          </div>
        )}
        {layout === "all" && (
          <div aria-hidden="true" className="flex flex-col gap-1">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="flex items-center gap-5 px-2 py-2">
                <Skeleton className="aspect-video w-28 shrink-0 sm:w-36 lg:w-44" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-4 w-2/3 max-w-md" />
                  <Skeleton className="h-3 w-1/3 max-w-40" />
                </div>
                <Skeleton className="hidden h-3 w-24 md:block" />
                <Skeleton className="hidden h-3 w-20 sm:block" />
              </div>
            ))}
          </div>
        )}
        {layout === "channels" && (
          <div aria-hidden="true" className="flex flex-col gap-10">
            {Array.from({ length: 2 }, (_, section) => (
              <div key={section} className="flex flex-col gap-3">
                <div className="flex items-center gap-3">
                  <div className="size-10 shrink-0 overflow-hidden rounded-full">
                    <Skeleton className="size-full" />
                  </div>
                  <Skeleton className="h-5 w-40" />
                </div>
                <div className={CHANNEL_ROW}>
                  {Array.from({ length: 4 }, (_, index) => (
                    <TileSkeleton key={index} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
