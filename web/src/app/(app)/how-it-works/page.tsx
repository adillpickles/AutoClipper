import type { Metadata } from "next";
import { Suspense } from "react";

import {
  HowItWorksSkeleton,
  HowItWorksView,
} from "@/components/how-it-works/how-it-works-view";
import { MainContent } from "@/components/shell/main-content";

export const metadata: Metadata = {
  title: "How it works",
  description:
    "Step through a finished Twitch VOD analysis — 10-second windows, chat and loudness signals, z-score ranking and the top 10 clips — plus the math and dataset v1 validation numbers.",
};

export default function HowItWorksPage() {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 sm:px-8">
      <MainContent className="flex flex-1 flex-col pt-4 pb-14 sm:pt-6">
        {/* The view reads ?job= on the client. */}
        <Suspense fallback={<HowItWorksSkeleton />}>
          <HowItWorksView />
        </Suspense>
      </MainContent>
    </div>
  );
}
