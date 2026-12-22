"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

import { endHighlightsTrips } from "@/lib/job-state";

/** Ends the highlights picker's trip to the clip editor once the app shows another page. */
export function HighlightsTrips() {
  const pathname = usePathname();
  useEffect(() => endHighlightsTrips(pathname), [pathname]);
  return null;
}
