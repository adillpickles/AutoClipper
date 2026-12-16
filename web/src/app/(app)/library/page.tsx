import type { Metadata } from "next";
import { Suspense } from "react";

import { LibrarySkeleton } from "@/components/library/library-skeleton";
import { LibraryView } from "@/components/library-view";
import { MainContent } from "@/components/shell/main-content";

export const metadata: Metadata = {
  title: "Library",
  description:
    "Every analyzed stream or video: open its results or progress, see it by channel, and delete what you no longer need.",
};

export default function LibraryPage() {
  return (
    // The whole width: the gallery adds columns as the window grows, instead of a centred
    // column with empty sides.
    <div className="flex w-full flex-1 flex-col px-4 sm:px-8">
      <MainContent className="flex flex-1 flex-col pt-3 pb-10 sm:pt-5">
        {/* The view reads ?state=, ?channel= and ?highlight= on the client. */}
        <Suspense fallback={<LibrarySkeleton layout="gallery" />}>
          <LibraryView />
        </Suspense>
      </MainContent>
    </div>
  );
}
