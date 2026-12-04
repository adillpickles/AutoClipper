import "@fontsource-variable/inter";
import type { Metadata, Viewport } from "next";
import type { CSSProperties } from "react";

import {
  SAMPLE_BANNER_HEIGHT,
  SampleBanner,
  SampleOverlays,
} from "@/components/sample/sample-mode";
import { SIDEBAR_INIT_SCRIPT } from "@/components/shell/sidebar-state";
import { SkipLink } from "@/components/ui/skip-link";
import { ToastProvider } from "@/components/ui/toast";
import { isSampleMode } from "@/lib/api/mode";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "AutoClipper",
    template: "%s · AutoClipper",
  },
  description:
    "Turn long Twitch VODs into ranked, captioned 9:16 clips and 16:9 highlights.",
};

/** Browser and OS chrome that honours theme-color matches the top bar (`--surface-canvas`). */
export const viewport: Viewport = {
  themeColor: "#0e0e10",
  colorScheme: "dark",
};

/**
 * The root layout: document, font, the skip link and the toasts (shared by every page). The
 * shell itself comes from the route groups: `(app)/layout.tsx` (sidebar and top bar) and
 * `(focus)/layout.tsx` (no sidebar). In sample mode (#347) a slim banner sits over every page,
 * with the "do this in the app" note and the guided tour.
 */
export default function RootLayout({ children }: LayoutProps<"/">) {
  const sample = isSampleMode();
  return (
    // Browser extensions (password managers, Grammarly, dark-mode tools) add attributes to <html>
    // and <body> before React hydrates; that's not an app bug, so only these two elements'
    // own attributes are exempt from the hydration check (#217). <html data-sidebar> is also
    // set before hydration, by the script below.
    <html
      lang="en"
      className="h-full antialiased"
      data-sidebar="collapsed"
      style={
        sample
          ? ({ "--sample-banner-h": SAMPLE_BANNER_HEIGHT } as CSSProperties)
          : undefined
      }
      suppressHydrationWarning
    >
      <head>
        {/* Dynamic runtime API origin for prebuilt standalone desktop launches (#70). */}
        {/* eslint-disable-next-line @next/next/no-sync-scripts */}
        <script src="/runtime-config.js" />
        {/* Restore the remembered sidebar width before the first paint. */}
        <script dangerouslySetInnerHTML={{ __html: SIDEBAR_INIT_SCRIPT }} />
      </head>
      <body
        className="flex min-h-full flex-col bg-surface-canvas font-sans text-ink-primary"
        suppressHydrationWarning
      >
        <SkipLink />
        <ToastProvider>
          {sample && <SampleBanner />}
          {children}
          {sample && <SampleOverlays />}
        </ToastProvider>
      </body>
    </html>
  );
}
