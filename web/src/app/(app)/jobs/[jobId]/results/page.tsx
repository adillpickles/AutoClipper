import type { Metadata } from "next";
import { Suspense } from "react";

import { ClipGridSkeleton } from "@/components/results/clip-grid";
import { ResultsScreen } from "@/components/results-screen";
import { MainContent } from "@/components/shell/main-content";

export const metadata: Metadata = {
  title: "Results",
};

/** A job's results, and its progress while it runs (`/jobs/<id>` redirects here). */
export default function ResultsPage() {
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
      <MainContent className="flex flex-1 flex-col pt-4 pb-10 sm:pt-6">
        <Suspense
          fallback={<ClipGridSkeleton count={10} label="Loading the clips" />}
        >
          <ResultsScreen />
        </Suspense>
      </MainContent>
    </div>
  );
}
