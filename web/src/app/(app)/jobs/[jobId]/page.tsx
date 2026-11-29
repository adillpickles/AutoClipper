import type { Metadata } from "next";
import { Suspense } from "react";

import { JobProgress } from "@/components/job-progress";
import { JobProgressSkeleton } from "@/components/ui/skeleton";

export const metadata: Metadata = {
  title: "Analysis",
};

export default function JobPage() {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col px-4 sm:px-8">
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col pt-6 pb-10 focus:outline-none sm:pt-12"
      >
        <Suspense fallback={<JobProgressSkeleton heading="h1" />}>
          <JobProgress />
        </Suspense>
      </main>
    </div>
  );
}
