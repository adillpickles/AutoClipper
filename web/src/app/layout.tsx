import "@fontsource-variable/inter";
import type { Metadata, Viewport } from "next";
import { Suspense } from "react";

import { HighlightsTrips } from "@/components/highlights-trips";
import { SampleNote, SampleTourLayer } from "@/components/sample/sample-mode";
import { SIDEBAR_INIT_SCRIPT } from "@/components/shell/sidebar-state";
import { SkipLink } from "@/components/ui/skip-link";
import { ToastProvider } from "@/components/ui/toast";
import { PageScrollbar } from "@/components/window/page-scrollbar";
import { WindowControls } from "@/components/window/window-controls";
import { WindowMessages } from "@/components/window/window-messages";
import { isSampleMode } from "@/lib/api/mode";
import { APP_WINDOW_SCRIPT } from "@/lib/app-window";
import { FIRST_RUN_COVER_SCRIPT, onboardingPossible } from "@/lib/onboarding";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "AutoClipper",
    template: "%s · AutoClipper",
  },
  description:
    "Turn a long stream or video into ranked, captioned 9:16 clips and 16:9 highlights.",
};

/** Browser and OS chrome that honours theme-color matches the top bar (`--surface-canvas`). */
export const viewport: Viewport = {
  themeColor: "#0e0e10",
  colorScheme: "dark",
};

/**
 * The root layout: document, font, the skip link and the toasts (shared by every page). The
 * shell itself comes from the route groups: `(app)/layout.tsx` (sidebar and top bar) and
 * `(focus)/layout.tsx` (no sidebar). In sample mode (#347) the "do this in the app" note and the
 * guided tour sit over every page.
 */
export default function RootLayout({ children }: LayoutProps<"/">) {
  const sample = isSampleMode();
  return (
    // Browser extensions (password managers, Grammarly, dark-mode tools) add attributes to <html>
    // and <body> before React hydrates; that's not an app bug, so only these two elements'
    // own attributes are exempt from the hydration check (#217). The data-* attributes set
    // before hydration, by the scripts below and by AutoClipper's window, are on <html> too.
    <html
      lang="en"
      className="h-full antialiased"
      data-sidebar="collapsed"
      suppressHydrationWarning
    >
      <head>
        {/* Dynamic runtime API origin for prebuilt standalone desktop launches (#70). */}
        {/* eslint-disable-next-line @next/next/no-sync-scripts */}
        <script src="/runtime-config.js" />
        {/* Restore the remembered sidebar width before the first paint. */}
        <script dangerouslySetInnerHTML={{ __html: SIDEBAR_INIT_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: APP_WINDOW_SCRIPT }} />
        {onboardingPossible() && (
          <script
            dangerouslySetInnerHTML={{ __html: FIRST_RUN_COVER_SCRIPT }}
          />
        )}
      </head>
      <body
        className="flex min-h-full flex-col bg-surface-canvas font-sans text-ink-primary"
        suppressHydrationWarning
      >
        <SkipLink />
        <Suspense fallback={null}>
          <HighlightsTrips />
        </Suspense>
        <ToastProvider>
          {/* Before the page, so the tour's bar (after "Maybe later") sits above it. */}
          {sample && <SampleTourLayer />}
          {children}
          {sample && <SampleNote />}
          <WindowMessages />
        </ToastProvider>
        <PageScrollbar />
        <WindowControls />
      </body>
    </html>
  );
}
