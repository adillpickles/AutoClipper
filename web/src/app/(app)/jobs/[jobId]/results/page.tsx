import type { Metadata } from "next";
import { Suspense } from "react";

import { ResultsScreen } from "@/components/results-screen";
import { ClipListSkeleton } from "@/components/ui/skeleton";

export const metadata: Metadata = {
  title: "Results",
};

export default function ResultsPage() {
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col pt-4 pb-10 focus:outline-none sm:pt-6"
      >
        <Suspense fallback={<ClipListSkeleton heading="h1" />}>
          <ResultsScreen />
        </Suspense>
      </main>
    </div>
  );
}
