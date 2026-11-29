import type { Metadata } from "next";
import { Suspense } from "react";

import { ClipGridSkeleton } from "@/components/results/clip-grid";
import { ResultsScreen } from "@/components/results-screen";

export const metadata: Metadata = {
  title: "Results",
};

/** A job's results, and its progress while it runs (`/jobs/<id>` redirects here). */
export default function ResultsPage() {
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col pt-4 pb-10 focus:outline-none sm:pt-6"
      >
        <Suspense
          fallback={<ClipGridSkeleton count={10} label="Loading the clips" />}
        >
          <ResultsScreen />
        </Suspense>
      </main>
    </div>
  );
}
