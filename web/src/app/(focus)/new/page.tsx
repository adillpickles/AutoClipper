import type { Metadata } from "next";
import { Suspense } from "react";

import { SetupView } from "@/components/setup/setup-view";

export const metadata: Metadata = {
  title: "New analysis",
};

/** The setup page between pasting a link and starting the analysis. */
export default function NewAnalysisPage() {
  return (
    <Suspense fallback={<div className="h-12 shrink-0" />}>
      <SetupView />
    </Suspense>
  );
}
